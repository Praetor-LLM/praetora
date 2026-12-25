import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  AdminRepository,
  hashPassword,
  permissionsFor,
  temporaryPassword,
  USERNAME_PATTERN,
} from '../admin-auth/index.js';
import { AuditEventRepository } from '../audit/index.js';
import { type AppConfig, ConfigValidationError, loadConfig } from '../config/index.js';
import { CredentialRepository, CredentialService } from '../credentials/index.js';
import { connectPostgres, type Database } from '../database/index.js';
import { createCredentialProvisioner } from '../gateway/index.js';
import { ApiKeyRepository } from '../platform-auth/index.js';
import {
  INSTALLATION_SCOPE,
  ALL_CUSTOMER_TENANTS,
  AuthorizationService,
  ID_PATTERN,
  isPlatformAction,
  type PlatformAction,
  PostgresTenancyDirectory,
  TenancyRepository,
  type TenantStatus,
  trustedProductScope,
} from '../tenancy/index.js';

// Operator CLI for provisioning tenants, grants and platform API keys. Runs with the runtime DATABASE_URL (data privileges only) and writes an audit event
// for every change. Usage: `node dist/cli/admin.js <command> [args]` (see `help`).

export const USAGE = `Usage: admin <command> [options]

  product:create <productId>
  product:status <productId> <active|suspended>
  customer:create <productId> <customerId> [--parent <customerId>]
  customer:status <productId> <customerId> <active|suspended>
  customer:list <productId>
  grant:create <productId> --grantee <customerId|product> --target <customerId|*|product>
               --actions <a,b> [--include-resources]
  key:issue <productId> --name <name> --scopes <a,b> [--customers <a,b>]
            [--resource-types <a,b>] [--expires-days <n>]
  key:list <productId>
  key:revoke <productId> <keyId>
  credentials:reconcile   retry stuck BYOK provisioning/deletion (safe to run repeatedly)
  platform-admin:bootstrap <username> [--name <display name>]
                          create the first platform administrator (owner); only when none exist
  platform-admin:reset <username>
                          break-glass: new temporary password, second factor removed, unlocked`;

export class CliUsageError extends Error {}

export interface AdminDeps {
  readonly tenancy: TenancyRepository;
  readonly apiKeys: ApiKeyRepository;
  readonly audit: AuditEventRepository;
  readonly credentials: CredentialService;
  readonly admins: AdminRepository;
  readonly out: (line: string) => void;
}

const ACTOR = 'operator-cli';

function id(value: string | undefined, what: string): string {
  if (value === undefined || !ID_PATTERN.test(value)) throw new CliUsageError(`Invalid or missing ${what}`);
  return value;
}

function status(value: string | undefined): TenantStatus {
  if (value !== 'active' && value !== 'suspended') throw new CliUsageError('Status must be active or suspended');
  return value;
}

function list(value: string | undefined): string[] | null {
  return value === undefined
    ? null
    : value
        .split(',')
        .map((v) => v.trim())
        .filter((v) => v !== '');
}

function actions(value: string | undefined): PlatformAction[] {
  const parsed = list(value) ?? [];
  if (parsed.length === 0 || !parsed.every(isPlatformAction)) {
    throw new CliUsageError('Actions/scopes must be a comma-separated list of platform actions');
  }
  return parsed;
}

export async function runAdminCommand(argv: readonly string[], deps: AdminDeps): Promise<void> {
  const { positionals, values } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    strict: true,
    options: {
      parent: { type: 'string' },
      grantee: { type: 'string' },
      target: { type: 'string' },
      actions: { type: 'string' },
      'include-resources': { type: 'boolean', default: false },
      name: { type: 'string' },
      scopes: { type: 'string' },
      customers: { type: 'string' },
      'resource-types': { type: 'string' },
      'expires-days': { type: 'string' },
    },
  });
  const [command, ...args] = positionals;
  const correlationId = `cli-${randomUUID()}`;
  const audit = async (productId: string, action: string, targetType: string, targetId: string | null) => {
    await deps.audit.append(trustedProductScope(productId), {
      action,
      targetType,
      targetId,
      outcome: 'success',
      actorId: ACTOR,
      apiKeyId: null,
      correlationId,
    });
  };

  const adminAudit = (action: string, adminId: string, username: string) =>
    deps.admins.appendAudit({
      actorAdminId: null,
      actorUsername: ACTOR,
      action,
      targetType: 'platform_admin',
      targetId: adminId,
      outcome: 'success',
      ipAddress: null,
      correlationId,
      metadata: { target_username: username },
    });

  switch (command) {
    case 'product:create': {
      const productId = id(args[0], 'productId');
      await deps.tenancy.createProductTenant(INSTALLATION_SCOPE, productId);
      await audit(productId, 'product_tenant.created', 'product_tenant', productId);
      deps.out(`Created product tenant ${productId}`);
      return;
    }
    case 'product:status': {
      const productId = id(args[0], 'productId');
      if (!(await deps.tenancy.setProductTenantStatus(INSTALLATION_SCOPE, productId, status(args[1])))) {
        throw new CliUsageError('Product tenant not found');
      }
      await audit(productId, 'product_tenant.status_changed', 'product_tenant', productId);
      deps.out(`Product tenant ${productId} is now ${args[1]}`);
      return;
    }
    case 'customer:create': {
      const productId = id(args[0], 'productId');
      const customerId = id(args[1], 'customerId');
      const parent = values.parent === undefined ? null : id(values.parent, 'parent customerId');
      await deps.tenancy.createCustomerTenant(trustedProductScope(productId), {
        id: customerId,
        parentCustomerTenantId: parent,
      });
      await audit(productId, 'customer_tenant.created', 'customer_tenant', customerId);
      deps.out(`Created customer tenant ${customerId} under ${productId}`);
      return;
    }
    case 'customer:status': {
      const productId = id(args[0], 'productId');
      const customerId = id(args[1], 'customerId');
      if (!(await deps.tenancy.setCustomerTenantStatus(trustedProductScope(productId), customerId, status(args[2])))) {
        throw new CliUsageError('Customer tenant not found');
      }
      await audit(productId, 'customer_tenant.status_changed', 'customer_tenant', customerId);
      deps.out(`Customer tenant ${customerId} is now ${args[2]}`);
      return;
    }
    case 'customer:list': {
      const productId = id(args[0], 'productId');
      for (const c of await deps.tenancy.listCustomerTenants(trustedProductScope(productId))) {
        deps.out(`${c.id}\t${c.status}\tparent=${c.parentCustomerTenantId ?? '-'}`);
      }
      return;
    }
    case 'grant:create': {
      const productId = id(args[0], 'productId');
      const grantee = values.grantee === 'product' ? null : id(values.grantee, '--grantee');
      const target =
        values.target === 'product'
          ? null
          : values.target === ALL_CUSTOMER_TENANTS
            ? ALL_CUSTOMER_TENANTS
            : id(values.target, '--target');
      const grant = await deps.tenancy.createGrant(trustedProductScope(productId), {
        granteeCustomerTenantId: grantee,
        targetCustomerTenantId: target,
        includeResourceScoped: values['include-resources'] === true,
        actions: actions(values.actions),
      });
      await audit(productId, 'access_grant.created', 'access_grant', grant.id);
      deps.out(`Created grant ${grant.id}`);
      return;
    }
    case 'key:issue': {
      const productId = id(args[0], 'productId');
      const days = values['expires-days'];
      if (days !== undefined && !/^[1-9]\d{0,3}$/.test(days)) throw new CliUsageError('--expires-days must be 1-9999');
      const { plaintext, key } = await deps.apiKeys.issue(trustedProductScope(productId), {
        name: values.name ?? '',
        scopes: actions(values.scopes),
        expiresAt: days === undefined ? null : new Date(Date.now() + Number(days) * 86_400_000),
        allowedCustomerTenantIds: list(values.customers),
        allowedResourceTypes: list(values['resource-types']),
      });
      await audit(productId, 'api_key.issued', 'api_key', key.keyId);
      deps.out(`Issued API key ${key.keyId} for ${productId}.`);
      deps.out('Store it now in the consuming product secret store; it cannot be shown again:');
      deps.out(plaintext);
      return;
    }
    case 'key:list': {
      const productId = id(args[0], 'productId');
      for (const k of await deps.apiKeys.list(trustedProductScope(productId))) {
        deps.out(
          `${k.keyId}\t${k.status}\t${k.name}\tscopes=${k.scopes.join(',')}\texpires=${k.expiresAt?.toISOString() ?? 'never'}`,
        );
      }
      return;
    }
    case 'key:revoke': {
      const productId = id(args[0], 'productId');
      const keyId = args[1];
      if (keyId === undefined || !(await deps.apiKeys.revoke(trustedProductScope(productId), keyId))) {
        throw new CliUsageError('API key not found for this product');
      }
      await audit(productId, 'api_key.revoked', 'api_key', keyId);
      deps.out(`Revoked API key ${keyId}`);
      return;
    }
    case 'platform-admin:bootstrap': {
      const username = (args[0] ?? '').trim().toLowerCase();
      if (!USERNAME_PATTERN.test(username)) {
        throw new CliUsageError('Username must be 3-64 lowercase letters, digits, ".", "_" or "-"');
      }
      if ((await deps.admins.count()) > 0) {
        throw new CliUsageError('Platform administrators already exist; manage them in the console');
      }
      const password = temporaryPassword();
      const admin = await deps.admins.create({
        username,
        displayName: (values.name ?? username).slice(0, 100),
        passwordHash: await hashPassword(password),
        role: 'owner',
        permissions: permissionsFor('owner'),
        createdBy: null,
      });
      await adminAudit('admin.bootstrapped', admin.id, username);
      deps.out(`Created platform administrator ${username} (owner).`);
      deps.out('Sign in to the console with this temporary password. You must change it and set up');
      deps.out('an authenticator app at first sign-in. It is shown only once:');
      deps.out(password);
      return;
    }
    case 'platform-admin:reset': {
      const admin = await deps.admins.findByUsername((args[0] ?? '').trim().toLowerCase());
      if (admin === undefined) throw new CliUsageError('Platform administrator not found');
      const password = temporaryPassword();
      await deps.admins.update(admin.id, {
        passwordHash: await hashPassword(password),
        mustChangePassword: true,
        passwordChangedAt: new Date(),
        status: 'active',
        totpSecret: null,
        totpPendingSecret: null,
        totpEnabledAt: null,
        totpLastStep: null,
      });
      await deps.admins.replaceRecoveryCodes(admin.id, []);
      await deps.admins.clearFailures(admin.id);
      await deps.admins.revokeAllSessions(admin.id);
      await adminAudit('admin.break_glass_reset', admin.id, admin.username);
      deps.out(`Reset ${admin.username}: sessions revoked, second factor removed, account unlocked.`);
      deps.out('Temporary password (change it and set up the authenticator at next sign-in):');
      deps.out(password);
      return;
    }
    case 'credentials:reconcile': {
      const report = await deps.credentials.reconcile();
      deps.out(
        `Reconciled credentials: ${report.markedFailed} marked failed, ${report.deprovisioned} deprovisioned, ${report.errors} errors`,
      );
      return;
    }
    default:
      throw new CliUsageError(USAGE);
  }
}

export function createAdminDeps(db: Database, config: AppConfig, out: (line: string) => void): AdminDeps {
  const tenancy = new TenancyRepository(db);
  const audit = new AuditEventRepository(db);
  return {
    tenancy,
    apiKeys: new ApiKeyRepository(db, config),
    audit,
    credentials: new CredentialService(
      new CredentialRepository(db),
      new AuthorizationService(new PostgresTenancyDirectory(tenancy)),
      audit,
      createCredentialProvisioner(config),
    ),
    admins: new AdminRepository(db),
    out,
  };
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv.length === 0 || argv[0] === 'help' || argv[0] === '--help') {
    process.stdout.write(`${USAGE}\n`);
    return;
  }
  const config = loadConfig(process.env);
  const connection = connectPostgres({
    url: config.databaseUrl!,
    poolMax: 1,
    statementTimeoutMs: config.databaseStatementTimeoutMs,
    applicationName: 'praetor-admin-cli',
  });
  try {
    await runAdminCommand(
      argv,
      createAdminDeps(connection.db, config, (line) => process.stdout.write(`${line}\n`)),
    );
  } finally {
    await connection.close();
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((err: unknown) => {
    const message =
      err instanceof CliUsageError || err instanceof ConfigValidationError
        ? err.message
        : `Command failed: ${err instanceof Error ? err.message : String(err)}`;
    process.stderr.write(`${message}\n`);
    process.exit(1);
  });
}
