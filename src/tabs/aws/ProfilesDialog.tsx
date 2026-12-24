import { useState } from "react";
import * as api from "../../api";
import type { AwsProfile, AwsProfileForm } from "../../api";
import { t } from "../../i18n";
import { Button } from "../../ui/Button";
import { Dialog } from "../../ui/Dialog";
import { Field, Input } from "../../ui/Field";
import { usePrompt } from "../../ui/prompt";
import { SegmentedControl } from "../../ui/SegmentedControl";
import { useToast } from "../../ui/toast";

const KIND_LABEL = { sso: "aws.kindSso", keys: "aws.kindKeys", other: "aws.kindOther" } as const;

const blank: AwsProfileForm = {
  name: "",
  kind: "sso",
  region: "",
  ssoStartUrl: "",
  ssoRegion: "",
  ssoAccountId: "",
  ssoRoleName: "",
  accessKeyId: "",
  hasSecret: false,
};

/**
 * Lists the AWS profiles and adds, edits and deletes them in the AWS config
 * and credentials files, through Go. The secret access key is typed here
 * and sent once; Go never sends one back. onChanged tells the tab which profile changed.
 */
export function ProfilesDialog({ profiles, onChanged, onSignedOut, onClose }: {
  profiles: AwsProfile[];
  /** A profile was saved or deleted; name says which. */
  onChanged: (name: string) => void;
  onSignedOut: () => void;
  onClose: () => void;
}) {
  const { confirm } = usePrompt();
  const { push } = useToast();
  const [form, setForm] = useState<AwsProfileForm | null>(null);
  const [create, setCreate] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const set = (patch: Partial<AwsProfileForm>) => setForm((f) => f && { ...f, ...patch });

  const edit = async (name: string) => {
    setError("");
    try {
      setForm(await api.awsProfileGet(name));
      setCreate(false);
    } catch (e) {
      push("error", api.errorInfo(e).message);
    }
  };

  const save = async () => {
    if (!form) return;
    const newSecret = form.kind === "keys" && !!form.secretAccessKey;
    const ok = await confirm(t(create ? "aws.confirmCreateProfile" : "aws.confirmSaveProfile", { name: form.name }) + (newSecret ? " " + t("aws.backupNote") : ""), {
      confirmLabel: t("aws.save"),
    });
    if (!ok) return;
    setBusy(true);
    setError("");
    try {
      await api.awsProfileSave(form, create);
      setForm(null);
      push("success", t("aws.profileSaved", { name: form.name }));
      onChanged(form.name);
    } catch (e) {
      setError(api.errorInfo(e).message);
    } finally {
      setBusy(false);
    }
  };

  const remove = async (p: AwsProfile) => {
    const ok = await confirm(t("aws.confirmDeleteProfile", { name: p.name }) + (p.kind === "keys" ? " " + t("aws.backupNote") : ""), {
      confirmLabel: t("aws.delete"),
    });
    if (!ok) return;
    try {
      await api.awsProfileDelete(p.name);
      push("success", t("aws.profileDeleted", { name: p.name }));
      onChanged(p.name);
    } catch (e) {
      push("error", api.errorInfo(e).message);
    }
  };

  const signOut = async () => {
    if (!(await confirm(t("aws.confirmSignOut"), { confirmLabel: t("aws.signOut") }))) return;
    setBusy(true);
    try {
      await api.awsSignOut();
      push("success", t("aws.signedOut"));
      onSignedOut();
    } catch (e) {
      push("error", api.errorInfo(e).message);
    } finally {
      setBusy(false);
    }
  };

  if (form) {
    const shared = !!form.ssoSession;
    const other = form.kind === "other";
    return (
      <Dialog
        title={create ? t("aws.newProfile") : t("aws.editProfile", { name: form.name })}
        onClose={() => setForm(null)}
        dismissible={false}
        footer={
          <>
            <Button onClick={() => setForm(null)}>{t("common.cancel")}</Button>
            <Button variant="primary" disabled={busy || !form.name.trim()} onClick={save}>
              {t("aws.save")}
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-3">
          {create && (
            <Field label={t("aws.profileName")}>
              <Input value={form.name} onChange={(e) => set({ name: e.target.value.trim() })} autoFocus />
            </Field>
          )}
          {other ? (
            <p className="text-sm text-muted">{t("aws.otherOnlyRegion")}</p>
          ) : (
            <SegmentedControl
              label={t("aws.profileKind")}
              value={form.kind as "sso" | "keys"}
              onChange={(kind) => set({ kind })}
              options={[
                { value: "sso", label: t("aws.kindSso") },
                { value: "keys", label: t("aws.kindKeys") },
              ]}
            />
          )}
          {form.kind === "sso" && (
            <>
              <Field label={t("aws.ssoStartUrl")} hint={shared ? t("aws.sharedSession", { session: form.ssoSession ?? "" }) : undefined}>
                <Input value={form.ssoStartUrl} disabled={shared} placeholder="https://example.awsapps.com/start" onChange={(e) => set({ ssoStartUrl: e.target.value })} />
              </Field>
              <Field label={t("aws.ssoRegion")}>
                <Input value={form.ssoRegion} disabled={shared} placeholder="us-east-1" onChange={(e) => set({ ssoRegion: e.target.value.trim() })} />
              </Field>
              <Field label={t("aws.ssoAccountId")}>
                <Input value={form.ssoAccountId} inputMode="numeric" placeholder="123456789012" onChange={(e) => set({ ssoAccountId: e.target.value.trim() })} />
              </Field>
              <Field label={t("aws.ssoRoleName")}>
                <Input value={form.ssoRoleName} onChange={(e) => set({ ssoRoleName: e.target.value.trim() })} />
              </Field>
            </>
          )}
          {form.kind === "keys" && (
            <>
              <Field label={t("aws.accessKeyId")}>
                <Input value={form.accessKeyId} autoComplete="off" spellCheck={false} onChange={(e) => set({ accessKeyId: e.target.value.trim() })} />
              </Field>
              <Field label={t("aws.secretAccessKey")} hint={form.hasSecret ? t("aws.secretKept") : undefined}>
                <Input
                  type="password"
                  autoComplete="new-password"
                  value={form.secretAccessKey ?? ""}
                  onChange={(e) => set({ secretAccessKey: e.target.value.trim() })}
                />
              </Field>
            </>
          )}
          <Field label={t("aws.defaultRegion")}>
            <Input value={form.region} placeholder="us-east-1" onChange={(e) => set({ region: e.target.value.trim() })} />
          </Field>
          {error && (
            <p role="alert" className="text-sm text-danger allow-select break-words">
              {error}
            </p>
          )}
        </div>
      </Dialog>
    );
  }

  return (
    <Dialog
      title={t("aws.profiles")}
      onClose={onClose}
      size="lg"
      footer={
        <>
          <Button disabled={busy} onClick={signOut}>
            {t("aws.signOut")}
          </Button>
          <Button
            variant="primary"
            onClick={() => {
              setError("");
              setCreate(true);
              setForm({ ...blank });
            }}
          >
            {t("aws.newProfile")}
          </Button>
        </>
      }
    >
      {profiles.length === 0 ? (
        <p className="text-sm text-muted py-4">{t("aws.noProfiles")}</p>
      ) : (
        <ul className="flex flex-col gap-2">
          {profiles.map((p) => (
            <li key={p.name} className="flex items-center gap-3 px-3 py-2.5 rounded-card border border-line bg-field/40">
              <div className="flex-1 min-w-0">
                <div className="font-medium text-sm truncate allow-select">{p.name}</div>
                <div className="flex flex-wrap items-center gap-1.5 mt-1">
                  <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-medium border border-line bg-raised text-muted">
                    {t(KIND_LABEL[p.kind as keyof typeof KIND_LABEL] ?? "aws.kindOther")}
                  </span>
                  <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-mono text-muted border border-line">
                    {p.region || t("aws.noRegion")}
                  </span>
                </div>
              </div>
              <div className="flex items-center gap-1 shrink-0">
                <Button size="sm" variant="ghost" onClick={() => edit(p.name)}>
                  {t("aws.edit")}
                </Button>
                <Button size="sm" variant="ghost" onClick={() => remove(p)}>
                  {t("aws.delete")}
                </Button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </Dialog>
  );
}
