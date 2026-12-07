import React, { useEffect, useState } from "react";
import { X } from "lucide-react";
import { HostConfig } from "../lib/backend";

interface HostModalProps {
  open: boolean;
  initialHost: HostConfig | null;
  onClose: () => void;
  onSave: (cfg: HostConfig, connectAfterSave: boolean) => Promise<void>;
}

const emptyHost = (): HostConfig => ({
  id: "",
  name: "",
  host: "",
  port: 22,
  user: "root",
  authType: "key",
  keyPath: "",
  password: "",
  passphrase: "",
  initialPath: "/",
  source: "saved"
});

export const HostModal: React.FC<HostModalProps> = ({ open, initialHost, onClose, onSave }) => {
  const [form, setForm] = useState<HostConfig>(emptyHost());
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setForm(initialHost ? { ...initialHost } : emptyHost());
      setErr(null);
      setBusy(false);
    }
  }, [open, initialHost]);

  if (!open) return null;

  const submit = async (connectAfterSave: boolean) => {
    if (!form.host.trim()) {
      setErr("Host / IP is required");
      return;
    }
    const payload: HostConfig = {
      ...form,
      name: form.name.trim() || `${form.user.trim() || "root"}@${form.host.trim()}`,
      host: form.host.trim(),
      port: Number(form.port) || 22,
      user: form.user.trim() || "root",
      initialPath: form.initialPath.trim() || "/"
    };
    setBusy(true);
    setErr(null);
    try {
      await onSave(payload, connectAfterSave);
      onClose();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <span>{initialHost ? "Edit SSH Host" : "New SSH Host"}</span>
          <button className="icon-btn" onClick={onClose} title="Close">
            <X size={16} />
          </button>
        </div>
        <div className="modal-body">
          <div className="form-row">
            <label>Name</label>
            <input
              value={form.name}
              onChange={(e) => setForm({ ...form, name: e.target.value })}
              placeholder="e.g. 233-test"
            />
          </div>
          <div className="form-grid-2">
            <div className="form-row">
              <label>Host / IP</label>
              <input
                value={form.host}
                onChange={(e) => setForm({ ...form, host: e.target.value })}
                placeholder="192.168.20.233"
                autoFocus
              />
            </div>
            <div className="form-row">
              <label>Port</label>
              <input
                type="number"
                value={form.port}
                onChange={(e) => setForm({ ...form, port: Number(e.target.value) })}
              />
            </div>
          </div>
          <div className="form-grid-2">
            <div className="form-row">
              <label>User</label>
              <input
                value={form.user}
                onChange={(e) => setForm({ ...form, user: e.target.value })}
                placeholder="root"
              />
            </div>
            <div className="form-row">
              <label>Auth Type</label>
              <select
                value={form.authType}
                onChange={(e) => setForm({ ...form, authType: e.target.value as "key" | "password" })}
              >
                <option value="key">SSH Key</option>
                <option value="password">Password</option>
              </select>
            </div>
          </div>
          {form.authType === "key" ? (
            <>
              <div className="form-row">
                <label>Private Key Path (optional, defaults to ~/.ssh/id_rsa)</label>
                <input
                  value={form.keyPath}
                  onChange={(e) => setForm({ ...form, keyPath: e.target.value })}
                  placeholder="~/.ssh/id_rsa"
                />
              </div>
              <div className="form-row">
                <label>Key Passphrase (optional)</label>
                <input
                  type="password"
                  value={form.passphrase ?? ""}
                  onChange={(e) => setForm({ ...form, passphrase: e.target.value })}
                />
              </div>
            </>
          ) : (
            <div className="form-row">
              <label>Password</label>
              <input
                type="password"
                value={form.password ?? ""}
                onChange={(e) => setForm({ ...form, password: e.target.value })}
              />
            </div>
          )}
          <div className="form-row">
            <label>Initial Remote Directory</label>
            <input
              value={form.initialPath}
              onChange={(e) => setForm({ ...form, initialPath: e.target.value })}
              placeholder="/data/game/x1"
            />
          </div>
          {err && <div className="error-box">{err}</div>}
        </div>
        <div className="modal-footer">
          <button className="btn" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button className="btn" onClick={() => submit(false)} disabled={busy}>
            Save
          </button>
          <button className="btn btn-primary" onClick={() => submit(true)} disabled={busy}>
            {busy ? "Connecting..." : "Save & Connect"}
          </button>
        </div>
      </div>
    </div>
  );
};
