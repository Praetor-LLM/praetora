import { useEffect } from 'react';
import { useNavigate } from 'react-router';
import { useAdmin } from '../admin-session';
import { Icon, LogoMark } from '../ui/Icon';
import { AdminSignIn } from './platform/AdminSignIn';

// The console is for people only: the platform's users sign in with a password and an
// authenticator app (ADR 0020, 0021). Platform API keys are for products calling the API and are
// never accepted here.
export function SignIn() {
  const admin = useAdmin();
  const navigate = useNavigate();
  useEffect(() => {
    if (admin.info?.stage === 'active' && admin.recoveryCodes === null) void navigate('/platform');
  }, [admin.info, admin.recoveryCodes, navigate]);

  return (
    <div className="signin">
      <section className="signin-hero">
        <div className="brand" style={{ padding: 0 }}>
          <LogoMark />
          <span>Praetor LLM Console</span>
        </div>
        <div>
          <h1>One control room for every product's AI.</h1>
          <p>
            Manage products, their customers, keys and access; open any product's console to work with its credentials,
            prompts, models and knowledge; and keep usage and the audit trail in view.
          </p>
        </div>
        <div className="grid g-3" style={{ maxWidth: 620 }}>
          {(
            [
              ['shield', 'Tenant-isolated', 'Every product and customer sees only its own data.'],
              ['lock', 'Two-step sign-in', 'Password plus an authenticator app for every user.'],
              ['chart', 'Accountable', 'Every change and request is attributed and audited.'],
            ] as const
          ).map(([icon, title, text]) => (
            <div key={title} className="card" style={{ padding: 14 }}>
              <Icon name={icon} />
              <div className="strong" style={{ marginTop: 8 }}>
                {title}
              </div>
              <div className="small muted">{text}</div>
            </div>
          ))}
        </div>
      </section>

      <section className="signin-panel">
        <div>
          <h2 className="big-title">Sign in</h2>
          <p className="text-2" style={{ margin: '6px 0 0' }}>
            Use the account your platform administrator created for you.
          </p>
        </div>
        <AdminSignIn />
      </section>
    </div>
  );
}
