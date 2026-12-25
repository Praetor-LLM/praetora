-- ADR 0021: role bundles gained product-console permissions. Existing accounts store explicit
-- permission arrays, so extend them to match their role: owner and admin get consoles:manage;
-- operator and viewer get consoles:read. Custom roles are left unchanged.
UPDATE platform_admins
  SET permissions = array_append(permissions, 'consoles:manage'), updated_at = now()
  WHERE role IN ('owner', 'admin') AND NOT ('consoles:manage' = ANY(permissions));
--> statement-breakpoint
UPDATE platform_admins
  SET permissions = array_append(permissions, 'consoles:read'), updated_at = now()
  WHERE role IN ('operator', 'viewer') AND NOT ('consoles:read' = ANY(permissions));
