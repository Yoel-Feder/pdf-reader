import { describe, expect, it } from "vitest";
import { PDFDocument, StandardFonts } from "@cantoo/pdf-lib";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import { buildPdf, forgetPassword, loadForEditing, protectPdf, rememberPassword, unprotectPdf } from "./save-pdf";

async function sample() {
  const pdf = await PDFDocument.create();
  pdf.addPage().drawText("Private letter", { x: 50, y: 700, font: await pdf.embedFont(StandardFonts.Helvetica) });
  return pdf.save();
}

async function open(bytes: Uint8Array, password?: string) {
  return getDocument({ data: bytes.slice(), password, useWorkerFetch: false }).promise;
}

async function text(bytes: Uint8Array, password?: string) {
  const doc = await open(bytes, password);
  const tc = await (await doc.getPage(1)).getTextContent();
  return tc.items.map((i) => ("str" in i ? i.str : "")).join("");
}

const none = { noPrint: false, noCopy: false, noChanges: false };

describe("passwords", () => {
  it("protects a copy so it needs the password", async () => {
    const locked = await protectPdf(await sample(), { password: "s3cret", ...none });
    await expect(open(locked)).rejects.toMatchObject({ name: "PasswordException" });
    await expect(open(locked, "wrong")).rejects.toMatchObject({ name: "PasswordException" });
    expect(await text(locked, "s3cret")).toBe("Private letter");
    // The text isn't readable in the file itself.
    expect(new TextDecoder("latin1").decode(locked)).not.toContain("Private");
  });

  it("blocks printing and copying when asked", async () => {
    const locked = await protectPdf(await sample(), { password: "", noPrint: true, noCopy: true, noChanges: false });
    const doc = await open(locked);
    const perms = await doc.getPermissions();
    expect(perms).not.toBeNull();
    expect(perms).not.toContain(4); // PRINT
    expect(perms).not.toContain(16); // COPY
    expect(perms).toContain(8); // MODIFY_CONTENTS
  });

  it("keeps editing and saving a protected file with its password, and can remove it", async () => {
    const locked = await protectPdf(await sample(), { password: "pw", ...none });
    await expect(loadForEditing(locked)).rejects.toBeTruthy();
    rememberPassword("pw");
    const saved = await buildPdf(locked, []);
    expect(await text(saved, "pw")).toBe("Private letter");
    await expect(open(saved)).rejects.toMatchObject({ name: "PasswordException" });
    const open2 = await unprotectPdf(locked);
    expect(await text(open2)).toBe("Private letter");
    forgetPassword("pw");
  });

  it("keeps restrictions when a restricted file is saved again", async () => {
    const locked = await protectPdf(await sample(), { password: "", noPrint: true, noCopy: false, noChanges: false });
    const saved = await buildPdf(locked, []);
    const perms = await (await open(saved)).getPermissions();
    expect(perms).not.toContain(4);
    expect(perms).toContain(16);
  });
});
