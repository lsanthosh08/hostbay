import { useEffect, useRef, useState } from "react";
import * as api from "../../api";
import type { AwsSecret } from "../../api";
import { t } from "../../i18n";
import { Button } from "../../ui/Button";
import { Dialog } from "../../ui/Dialog";
import { Field, Input } from "../../ui/Field";
import { Spinner } from "../../ui/kit";
import { usePrompt } from "../../ui/prompt";
import { Textarea } from "../../ui/Textarea";
import { useToast } from "../../ui/toast";

const th = "text-left font-medium px-3 py-2 opacity-70";
const td = "px-3 py-2 border-t border-line align-top";

type Editing = { create: true; name: string; description: string; value: string } | { create: false; name: string; value: string };

/**
 * The region's Secrets Manager secrets. A value is fetched only on Reveal
 * and lives only in this component's state, so changing view, profile or
 * region (which unmounts it) or hiding the tab (visible false) forgets it.
 * Copy goes through Go, which never sends the value here. Every change asks
 * first, naming the account and region.
 */
export function SecretsView({ secrets, profile, region, account, visible, onChanged }: {
  secrets: AwsSecret[];
  profile: string;
  region: string;
  account: string;
  visible: boolean;
  onChanged: () => void;
}) {
  const { confirm, prompt } = usePrompt();
  const { push } = useToast();
  const [shown, setShown] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState("");
  const [editing, setEditing] = useState<Editing | null>(null);

  // Bumped whenever visibility changes or the tab hides; a Reveal still in
  // flight from an earlier visible generation is dropped even if the user
  // toggles away and right back.
  const visSeq = useRef(0);
  useEffect(() => {
    visSeq.current++;
    if (!visible) {
      setShown({});
      setEditing(null);
    }
  }, [visible]);

  const run = async (id: string, f: () => Promise<void>) => {
    setBusy(id);
    try {
      await f();
    } catch (e) {
      push("error", api.errorInfo(e).message);
    } finally {
      setBusy("");
    }
  };

  const reveal = (s: AwsSecret) =>
    run(s.name, async () => {
      const gen = visSeq.current;
      const v = await api.awsSecretValue(profile, region, s.arn || s.name);
      if (gen !== visSeq.current) return;
      setShown((m) => ({ ...m, [s.name]: v.binary ? t("aws.secretBinary") : v.text }));
    });
  const hide = (name: string) =>
    setShown((m) => {
      const { [name]: _, ...rest } = m;
      return rest;
    });
  const copy = (s: AwsSecret) =>
    run(s.name, async () => {
      await api.awsSecretCopy(profile, region, s.arn || s.name);
      push("success", t("aws.secretCopied"));
    });

  const remove = async (s: AwsSecret) => {
    const raw = await prompt(t("aws.recoveryDays"), "30");
    if (raw === null) return;
    const days = Number(raw);
    if (!Number.isInteger(days) || days < 7 || days > 30) return push("error", t("aws.recoveryRange"));
    if (!(await confirm(t("aws.confirmDeleteSecret", { name: s.name, account, region, days }), { confirmLabel: t("aws.delete") }))) return;
    await run(s.name, async () => {
      await api.awsSecretDelete(profile, region, s.arn || s.name, days);
      hide(s.name);
      push("success", t("aws.secretDeleted", { name: s.name, days }));
      onChanged();
    });
  };

  const save = async () => {
    if (!editing) return;
    const ask = editing.create ? "aws.confirmCreateSecret" : "aws.confirmPutSecret";
    if (!(await confirm(t(ask, { name: editing.name, account, region }), { confirmLabel: t("aws.save") }))) return;
    const id = editing.create ? editing.name : (secrets.find((s) => s.name === editing.name)?.arn ?? editing.name);
    await run(editing.name, async () => {
      if (editing.create) await api.awsSecretCreate(profile, region, editing.name, editing.description, editing.value);
      else await api.awsSecretPut(profile, region, id, editing.value);
      hide(editing.name);
      setEditing(null);
      push("success", t("aws.secretSaved", { name: editing.name }));
      onChanged();
    });
  };

  return (
    <>
      <div className="flex items-center gap-2 px-3 py-2">
        <Button size="sm" onClick={() => setEditing({ create: true, name: "", description: "", value: "" })}>
          {t("aws.newSecret")}
        </Button>
      </div>
      {secrets.length > 0 && (
        <table className="w-full text-sm">
          <thead>
            <tr>
              <th className={th}>{t("aws.name")}</th>
              <th className={th}>{t("aws.lastChanged")}</th>
              <th className={th}>{t("aws.rotation")}</th>
              <th className={th}>{t("aws.actions")}</th>
            </tr>
          </thead>
          <tbody>
            {secrets.map((s) => (
              <tr key={s.arn || s.name}>
                <td className={`${td} allow-select break-all`}>
                  {s.name}
                  {s.description && <div className="text-xs text-muted">{s.description}</div>}
                  {s.name in shown && (
                    <pre className="mt-1 p-2 rounded-control bg-field font-mono text-xs whitespace-pre-wrap break-all allow-select">{shown[s.name]}</pre>
                  )}
                </td>
                <td className={td}>{s.lastChanged ? new Date(s.lastChanged).toLocaleString() : ""}</td>
                <td className={td}>{t(s.rotation ? "aws.rotationOn" : "aws.rotationOff")}</td>
                <td className={td}>
                  <div className="flex flex-wrap gap-1">
                    {busy === s.name && <Spinner />}
                    {s.name in shown ? (
                      <Button size="sm" onClick={() => hide(s.name)}>
                        {t("aws.hide")}
                      </Button>
                    ) : (
                      <Button size="sm" disabled={!!busy} onClick={() => reveal(s)}>
                        {t("aws.reveal")}
                      </Button>
                    )}
                    <Button size="sm" variant="ghost" disabled={!!busy} onClick={() => copy(s)}>
                      {t("aws.copy")}
                    </Button>
                    <Button size="sm" variant="ghost" disabled={!!busy} onClick={() => setEditing({ create: false, name: s.name, value: "" })}>
                      {t("aws.newValue")}
                    </Button>
                    <Button size="sm" variant="ghost" disabled={!!busy} onClick={() => remove(s)}>
                      {t("aws.delete")}
                    </Button>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {editing && (
        <Dialog
          title={editing.create ? t("aws.newSecret") : t("aws.newValueFor", { name: editing.name })}
          onClose={() => setEditing(null)}
          dismissible={false}
          footer={
            <>
              <Button onClick={() => setEditing(null)}>{t("common.cancel")}</Button>
              <Button variant="primary" disabled={!!busy || !editing.name.trim() || !editing.value} onClick={save}>
                {t("aws.save")}
              </Button>
            </>
          }
        >
          <div className="flex flex-col gap-3">
            {editing.create && (
              <>
                <Field label={t("aws.secretName")}>
                  <Input value={editing.name} autoFocus onChange={(e) => setEditing({ ...editing, name: e.target.value.trim() })} />
                </Field>
                <Field label={t("aws.description")}>
                  <Input value={editing.description} onChange={(e) => setEditing({ ...editing, description: e.target.value })} />
                </Field>
              </>
            )}
            <Field label={t("aws.secretValue")} hint={t("aws.secretValueHint")}>
              <Textarea
                aria-label={t("aws.secretValue")}
                className="w-full min-h-32 px-2 font-mono"
                autoComplete="off"
                spellCheck={false}
                autoFocus={!editing.create}
                value={editing.value}
                onChange={(e) => setEditing({ ...editing, value: e.target.value })}
              />
            </Field>
          </div>
        </Dialog>
      )}
    </>
  );
}
