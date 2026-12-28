import { useState } from 'react';
import { Eye, EyeOff, KeyRound, X } from 'lucide-react';
import { api } from '../api.js';

export default function AuthModal({ initialMode = 'login', onClose, onSuccess, notify }) {
  const [mode, setMode] = useState(initialMode);
  const [displayName, setDisplayName] = useState('');
  const [workspaceName, setWorkspaceName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPw, setShowPw] = useState(false);
  const [resetToken, setResetToken] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [devResetToken, setDevResetToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  async function submit(e) {
    e.preventDefault(); setErr(''); setBusy(true);
    try {
      if (mode === 'login') {
        await api.login({ email, password });
        notify('Welcome back to MindPilot AI!'); await onSuccess();
      } else if (mode === 'register') {
        const res = await api.register({ display_name: displayName, workspace_name: workspaceName, email, password });
        notify(res.dev_verify_token ? `Created! Verify token: ${res.dev_verify_token}` : 'Workspace created!');
        await onSuccess(res.dev_verify_token || '');
      } else {
        if (!resetToken) {
          const r = await api.forgotPassword(email);
          if (r.dev_reset_token) { setDevResetToken(r.dev_reset_token); setResetToken(r.dev_reset_token); }
          notify('Reset token generated.');
        } else {
          await api.resetPassword({ token: resetToken, new_password: newPassword });
          notify('Password updated! Please sign in.');
          setMode('login'); setResetToken(''); setNewPassword(''); setDevResetToken('');
        }
      }
    } catch (error) { setErr(error.message); }
    finally { setBusy(false); }
  }

  function fill(eAddr, pw) { setMode('login'); setEmail(eAddr); setPassword(pw); setErr(''); }

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <div className="row-inline" style={{ justifyContent: 'space-between', marginBottom: 14 }}>
          <div className="row-inline" style={{ gap: 8 }}>
            <KeyRound size={18} color="#38bdf8" />
            <h2 style={{ margin: 0, fontSize: 17 }}>{mode === 'login' ? 'Sign In to MindPilot AI' : mode === 'register' ? 'Create Free Agent Lab' : 'Reset Password'}</h2>
          </div>
          <button type="button" className="btn btn-ghost btn-sm" onClick={onClose}><X size={16} /></button>
        </div>
        <div className="auth-tabs">
          <button type="button" className={`auth-tab ${mode === 'login' ? 'active' : ''}`} onClick={() => setMode('login')}>Sign In</button>
          <button type="button" className={`auth-tab ${mode === 'register' ? 'active' : ''}`} onClick={() => setMode('register')}>Sign Up</button>
          <button type="button" className={`auth-tab ${mode === 'forgot' ? 'active' : ''}`} onClick={() => setMode('forgot')}>Reset</button>
        </div>
        <form onSubmit={submit}>
          {mode === 'register' && (
            <>
              <div className="field"><label>Full Name</label><input className="input" value={displayName} onChange={(e) => setDisplayName(e.target.value)} required /></div>
              <div className="field"><label>Workspace Name</label><input className="input" value={workspaceName} onChange={(e) => setWorkspaceName(e.target.value)} placeholder="My Agent Studio" /></div>
            </>
          )}
          <div className="field"><label>Email</label><input className="input" type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="owner@mindpilot.local" required /></div>
          {mode !== 'forgot' && (
            <div className="field">
              <label>Password</label>
              <div className="pw-wrap">
                <input className="input" type={showPw ? 'text' : 'password'} value={password} onChange={(e) => setPassword(e.target.value)} required />
                <button type="button" className="pw-toggle" onClick={() => setShowPw((v) => !v)}>{showPw ? <EyeOff size={16} /> : <Eye size={16} />}</button>
              </div>
            </div>
          )}
          {mode === 'forgot' && (
            <>
              {devResetToken && <div className="key-reveal" style={{ fontSize: 12 }}><strong>Dev Token:</strong> <code className="mono">{devResetToken}</code></div>}
              <div className="field"><label>Reset Token</label><input className="input mono" value={resetToken} onChange={(e) => setResetToken(e.target.value)} /></div>
              {resetToken && <div className="field"><label>New Password</label><input className="input" type={showPw ? 'text' : 'password'} value={newPassword} onChange={(e) => setNewPassword(e.target.value)} required minLength={6} /></div>}
            </>
          )}
          {err && <div className="badge badge-err" style={{ width: '100%', borderRadius: 8, padding: '8px 10px', marginBottom: 12 }}>{err}</div>}
          <button type="submit" className="btn btn-primary" style={{ width: '100%' }} disabled={busy}>{busy ? 'Please wait...' : mode === 'login' ? 'Sign In' : mode === 'register' ? 'Create Workspace' : resetToken ? 'Update Password' : 'Generate Token'}</button>
        </form>
        <div className="demo-creds">
          <div><strong>Quick Demo Logins:</strong></div>
          <button type="button" className="demo-cred-btn" onClick={() => fill('owner@mindpilot.local', 'Owner@123')}>Owner</button>
          <button type="button" className="demo-cred-btn" onClick={() => fill('builder@mindpilot.local', 'Builder@123')}>Builder</button>
          <button type="button" className="demo-cred-btn" onClick={() => fill('reviewer@mindpilot.local', 'Review@123')}>Reviewer</button>
          <button type="button" className="demo-cred-btn" onClick={() => fill('admin@mindpilot.local', 'Admin@123')}>Admin</button>
        </div>
      </div>
    </div>
  );
}
