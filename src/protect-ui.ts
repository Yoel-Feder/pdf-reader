import type { Protection } from "./save-pdf";

/**
 * The two password dialogs: asking for the password of a protected PDF when
 * opening it, and choosing a password and restrictions for a protected copy.
 * Passwords are never stored.
 */

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

const pwDialog = $<HTMLDialogElement>("password-dialog");
const pwInput = $<HTMLInputElement>("password-input");

/** Ask for the password of `name`. Resolves with it, or null if cancelled. */
export function askPassword(name: string, wrong: boolean): Promise<string | null> {
  $("password-text").textContent = `Type the password to open ${name}.`;
  $("password-wrong").hidden = !wrong;
  pwInput.value = "";
  return new Promise((resolve) => {
    const done = (value: string | null) => {
      pwDialog.removeEventListener("close", onClose);
      $("password-cancel").removeEventListener("click", onCancel);
      resolve(value);
    };
    const onClose = () => done(pwDialog.returnValue === "ok" ? pwInput.value : null);
    const onCancel = () => { pwDialog.returnValue = ""; pwDialog.close(); };
    pwDialog.addEventListener("close", onClose);
    $("password-cancel").addEventListener("click", onCancel);
    pwDialog.returnValue = "";
    pwDialog.showModal();
    pwInput.focus();
  });
}

const prDialog = $<HTMLDialogElement>("protect-dialog");
const pw1 = $<HTMLInputElement>("protect-pw");
const pw2 = $<HTMLInputElement>("protect-pw2");
const noPrint = $<HTMLInputElement>("protect-noprint");
const noCopy = $<HTMLInputElement>("protect-nocopy");
const noChanges = $<HTMLInputElement>("protect-nochanges");
const errorEl = $<HTMLElement>("protect-error");

/** Ask for a password and restrictions. Null if cancelled. */
export function askProtection(): Promise<Protection | null> {
  pw1.value = pw2.value = "";
  noPrint.checked = noCopy.checked = noChanges.checked = false;
  errorEl.hidden = true;
  return new Promise((resolve) => {
    let result: Protection | null = null;
    const go = () => {
      const problem = !pw1.value && !noPrint.checked && !noCopy.checked && !noChanges.checked
        ? "Type a password, or choose something to block."
        : pw1.value !== pw2.value ? "The two passwords are different."
        : "";
      errorEl.textContent = problem;
      errorEl.hidden = !problem;
      if (problem) return;
      result = { password: pw1.value, noPrint: noPrint.checked, noCopy: noCopy.checked, noChanges: noChanges.checked };
      prDialog.close();
    };
    const cancel = () => prDialog.close();
    const onClose = () => {
      $("protect-go").removeEventListener("click", go);
      $("protect-cancel").removeEventListener("click", cancel);
      prDialog.removeEventListener("close", onClose);
      pw1.value = pw2.value = "";
      resolve(result);
    };
    $("protect-go").addEventListener("click", go);
    $("protect-cancel").addEventListener("click", cancel);
    prDialog.addEventListener("close", onClose);
    prDialog.showModal();
    pw1.focus();
  });
}
