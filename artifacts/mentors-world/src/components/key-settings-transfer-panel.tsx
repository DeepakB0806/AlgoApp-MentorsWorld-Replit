import { useRef, useState } from "react";
import { Download, Upload } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useToast } from "@/hooks/use-toast";
import type { AppKeySettingFormValues } from "@/lib/key-settings";
import {
  decryptKeySettingsTransfer,
  encryptKeySettingsTransfer,
  KEY_SETTINGS_TRANSFER_MAX_FILE_LENGTH,
  KEY_SETTINGS_TRANSFER_PASSPHRASE_MIN_LENGTH,
} from "@/lib/key-settings-transfer";

interface KeySettingsTransferPanelProps {
  disabled: boolean;
  loadSavedValues: () => Promise<AppKeySettingFormValues>;
  importValues: (values: AppKeySettingFormValues) => Promise<{ restartRequired: boolean }>;
}

export function KeySettingsTransferPanel({
  disabled,
  loadSavedValues,
  importValues,
}: KeySettingsTransferPanelProps) {
  const { toast } = useToast();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [exportPassphrase, setExportPassphrase] = useState("");
  const [confirmPassphrase, setConfirmPassphrase] = useState("");
  const [importPassphrase, setImportPassphrase] = useState("");
  const [transferFile, setTransferFile] = useState<File | null>(null);
  const [isExporting, setIsExporting] = useState(false);
  const [isImporting, setIsImporting] = useState(false);

  async function handleExport() {
    if (exportPassphrase !== confirmPassphrase) {
      toast({
        title: "Passphrases do not match",
        description: "Enter the same passphrase in both export fields.",
        variant: "destructive",
      });
      return;
    }

    setIsExporting(true);
    try {
      const values = await loadSavedValues();
      const encrypted = await encryptKeySettingsTransfer(values, exportPassphrase);
      const blob = new Blob([JSON.stringify(encrypted, null, 2)], { type: "application/json" });
      const downloadUrl = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = downloadUrl;
      link.download = "algoapp-key-settings-encrypted.json";
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(downloadUrl), 1000);
      setExportPassphrase("");
      setConfirmPassphrase("");
      toast({
        title: "Encrypted transfer downloaded",
        description: "Keep the passphrase separate; it is not stored in the file or app.",
      });
    } catch (error) {
      toast({
        title: "Could not export Key Settings",
        description: error instanceof Error ? error.message : "Saved values could not be exported.",
        variant: "destructive",
      });
    } finally {
      setIsExporting(false);
    }
  }

  async function handleImport() {
    if (!transferFile) {
      toast({ title: "Choose an encrypted transfer file", variant: "destructive" });
      return;
    }
    if (transferFile.size > KEY_SETTINGS_TRANSFER_MAX_FILE_LENGTH) {
      toast({ title: "Transfer file is too large", variant: "destructive" });
      return;
    }

    setIsImporting(true);
    try {
      const values = await decryptKeySettingsTransfer(await transferFile.text(), importPassphrase);
      const result = await importValues(values);
      setImportPassphrase("");
      setTransferFile(null);
      if (fileInputRef.current) fileInputRef.current.value = "";
      toast({
        title: "Key Settings imported",
        description: result.restartRequired
          ? "Values are encrypted in this database. Restart or republish the API to activate them across instances."
          : "Values are encrypted and saved in this database.",
      });
    } catch {
      toast({
        title: "Import failed",
        description: "Check the file and passphrase, and confirm this environment has the Key Settings database table.",
        variant: "destructive",
      });
    } finally {
      setIsImporting(false);
    }
  }

  return (
    <details
      className="rounded-lg border border-border/70"
      data-testid="key-settings-transfer-panel"
    >
      <summary
        className="cursor-pointer px-4 py-3 font-medium"
        data-testid="summary-key-settings-transfer"
      >
        Transfer saved keys between environments
      </summary>
      <div className="space-y-4 border-t border-border/70 px-4 py-4">
        <p className="text-sm text-muted-foreground" data-testid="text-key-settings-transfer-security">
          The export is encrypted in this browser with AES-GCM. Use the same passphrase when importing it into
          Production. The passphrase is never sent to the server. On import, the browser sends the decrypted values
          over HTTPS to this environment's SuperAdmin save endpoint, which encrypts them with its own SESSION_SECRET.
          After import, restart or republish the API to activate the saved values across instances.
        </p>
        <div className="grid gap-5 md:grid-cols-2">
          <section className="space-y-3" aria-labelledby="key-settings-export-title">
            <h3 id="key-settings-export-title" className="text-sm font-semibold">Export from this environment</h3>
            <div className="space-y-2">
              <Label htmlFor="input-key-transfer-export-passphrase">Transfer passphrase</Label>
              <Input
                id="input-key-transfer-export-passphrase"
                type="password"
                autoComplete="new-password"
                value={exportPassphrase}
                onChange={(event) => setExportPassphrase(event.target.value)}
                disabled={disabled || isExporting || isImporting}
                data-testid="input-key-transfer-export-passphrase"
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="input-key-transfer-confirm-passphrase">Confirm passphrase</Label>
              <Input
                id="input-key-transfer-confirm-passphrase"
                type="password"
                autoComplete="new-password"
                value={confirmPassphrase}
                onChange={(event) => setConfirmPassphrase(event.target.value)}
                disabled={disabled || isExporting || isImporting}
                data-testid="input-key-transfer-confirm-passphrase"
              />
            </div>
            <p className="text-xs text-muted-foreground">
              Use at least {KEY_SETTINGS_TRANSFER_PASSPHRASE_MIN_LENGTH} characters. Remember it; it cannot be recovered.
            </p>
            <Button
              type="button"
              variant="outline"
              onClick={() => void handleExport()}
              disabled={disabled || isExporting || isImporting || !exportPassphrase || !confirmPassphrase}
              data-testid="button-export-key-settings"
            >
              <Download className="mr-2 h-4 w-4" />
              {isExporting ? "Encrypting..." : "Download encrypted file"}
            </Button>
          </section>

          <section className="space-y-3" aria-labelledby="key-settings-import-title">
            <h3 id="key-settings-import-title" className="text-sm font-semibold">Import into the destination</h3>
            <div className="space-y-2">
              <Label htmlFor="input-key-settings-transfer-file">Encrypted transfer file</Label>
              <Input
                ref={fileInputRef}
                id="input-key-settings-transfer-file"
                type="file"
                accept=".json,application/json"
                onChange={(event) => setTransferFile(event.target.files?.[0] ?? null)}
                disabled={disabled || isExporting || isImporting}
                data-testid="input-key-settings-transfer-file"
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="input-key-transfer-import-passphrase">Transfer passphrase</Label>
              <Input
                id="input-key-transfer-import-passphrase"
                type="password"
                autoComplete="current-password"
                value={importPassphrase}
                onChange={(event) => setImportPassphrase(event.target.value)}
                disabled={disabled || isExporting || isImporting}
                data-testid="input-key-transfer-import-passphrase"
              />
            </div>
            <Button
              type="button"
              variant="outline"
              onClick={() => void handleImport()}
              disabled={disabled || isExporting || isImporting || !transferFile || !importPassphrase}
              data-testid="button-import-key-settings"
            >
              <Upload className="mr-2 h-4 w-4" />
              {isImporting ? "Importing..." : "Import into this database"}
            </Button>
          </section>
        </div>
      </div>
    </details>
  );
}
