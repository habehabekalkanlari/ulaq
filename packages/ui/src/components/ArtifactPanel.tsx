/*
 * Kaynak notu: yan panelde dosya düzenleme deepseek-harness'in belge önizleme
 * paketinden uyarlandı (packages/client/ui-sidebar-documentpreview → saveEdit:
 * çakışmada diski yeniden oku, "kaydet / vazgeç" diyaloğu; UnsavedTabs: kapatırken
 * kaydedilmemiş değişiklik sorusu ve beforeunload bekçisi).
 * Uyarlama: Lexical/CodeMirror yerine düz textarea; kaynak değişim izleyicisi yok,
 * çakışma yalnız kaydetmede yakalanır; Cordis hizmetleri yerine prop olarak verilen
 * loadFile/saveFile API'si.
 *
 * MIT License
 *
 * Copyright (c) 2026 DeepSeek
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */
import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from "react";
import { buildHandoffMessage } from "../handoff";
import type { Artifact, BotProfileInfo } from "../types";
import SendToBotButton from "./SendToBotButton";

/** Diskten okunan / kaydedilen dosya; `version` açılıştaki sürüm (çakışma denetimi için). */
export interface EditableFile {
  path: string;
  content: string;
  version: string;
  size?: number;
}

export interface ArtifactPanelProps {
  artifact: Artifact | null;
  onClose(): void;
  bots?: BotProfileInfo[];
  onSendToBot?: (botId: string, draft: string) => void;
  /** loadFile + saveFile verilirse dosya diskten okunur ve düzenlenip kaydedilebilir
   *  (çalışma alanındaki UTF-8 dosyalar); verilmezse panel salt-okunur kalır. */
  loadFile?: (path: string) => Promise<EditableFile>;
  /** Açılış sürümüyle kaydeder; diskte değiştiyse 409 ile reddeder. */
  saveFile?: (path: string, content: string, version: string) => Promise<EditableFile>;
}

type Notice = { kind: "saved" | "saving" | "dirty" | "error"; text: string } | null;

function fileName(path: string): string {
  const parts = path.split(/[\\/]/);
  return parts[parts.length - 1] || path;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export default function ArtifactPanel({
  artifact,
  onClose,
  bots = [],
  onSendToBot,
  loadFile,
  saveFile,
}: ArtifactPanelProps) {
  const [copied, setCopied] = useState(false);
  const [file, setFile] = useState<EditableFile | null>(null);
  const [draft, setDraft] = useState("");
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<Notice>(null);
  const [conflict, setConflict] = useState<EditableFile | null>(null);
  const [confirmClose, setConfirmClose] = useState(false);

  const editable = Boolean(loadFile && saveFile);
  const path = artifact?.path;
  const dirty = editable && file !== null && draft !== file.content;

  // En son prop'lar ve taslak: efektler kimlik değişiminde yeniden çalışmasın diye ref'te tutulur.
  const loadFileRef = useRef(loadFile);
  const saveFileRef = useRef(saveFile);
  const onCloseRef = useRef(onClose);
  const draftRef = useRef(draft);
  const fileRef = useRef(file);
  loadFileRef.current = loadFile;
  saveFileRef.current = saveFile;
  onCloseRef.current = onClose;
  draftRef.current = draft;
  fileRef.current = file;
  // Başka dosyaya geçilirken kaydedilmemiş taslaklar yol başına hatırlanır; aynı dosya
  // aynı sürümle geri gelirse taslak geri yüklenir (sessizce kaybolmaz).
  const drafts = useRef(new Map<string, { draft: string; version: string }>());

  useEffect(() => {
    const currentPath = path;
    const load = loadFileRef.current;
    if (!currentPath || !load) {
      setFile(null);
      setDraft("");
      return;
    }
    let cancelled = false;
    // Başka dosyaya geçilirken ayrılan dosyanın kirli taslağı saklanır.
    const leaving = fileRef.current;
    if (leaving && leaving.path !== currentPath && draftRef.current !== leaving.content) {
      drafts.current.set(leaving.path, { draft: draftRef.current, version: leaving.version });
    }
    setLoading(true);
    setNotice(null);
    setConflict(null);
    setConfirmClose(false);
    load(currentPath)
      .then((loaded) => {
        if (cancelled) return;
        const remembered = drafts.current.get(currentPath);
        setFile(loaded);
        setDraft(
          remembered && remembered.version === loaded.version ? remembered.draft : loaded.content,
        );
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setFile(null);
        setDraft("");
        setNotice({ kind: "error", text: errorText(err) });
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
    // Yol değişince yeniden okunur; aynı dosyanın prop'u yeniden üretilse de dokunulmaz.
  }, [path, editable]);

  const content = editable && file ? draft : (artifact?.content ?? "");

  // Sayfa kapatılırken tarayıcı kaydedilmemiş değişikliği sorar.
  useEffect(() => {
    if (!dirty) return;
    const guard = (event: Event) => event.preventDefault();
    window.addEventListener("beforeunload", guard);
    return () => window.removeEventListener("beforeunload", guard);
  }, [dirty]);

  const persist = useCallback(
    async (target: EditableFile, text: string): Promise<boolean> => {
      setSaving(true);
      setNotice(null);
      try {
        const saved = await saveFileRef.current!(target.path, text, target.version);
        setFile(saved);
        // Kayıt sırasında yazılmışsa taslak kirli kalır; değilse temizlenir.
        if (draftRef.current === text) setDraft(saved.content);
        drafts.current.delete(target.path);
        setConflict(null);
        setNotice({ kind: "saved", text: "Kaydedildi" });
        return true;
      } catch (err) {
        // Diskte değişmiş (409): güncel hâli çek, kullanıcıya seçenek sun.
        if ((err as { status?: number } | null)?.status === 409) {
          setNotice(null);
          try {
            setConflict(await loadFileRef.current!(target.path));
          } catch (loadErr) {
            setConflict(null);
            setNotice({ kind: "error", text: errorText(loadErr) });
          }
        } else {
          setNotice({ kind: "error", text: errorText(err) });
        }
        return false;
      } finally {
        setSaving(false);
      }
    },
    [],
  );

  const save = useCallback((): Promise<boolean> => {
    if (!file || !saveFileRef.current || saving || !dirty) return Promise.resolve(false);
    return persist(file, draftRef.current);
  }, [file, saving, dirty, persist]);

  const requestClose = () => {
    if (!dirty) {
      onCloseRef.current();
      return;
    }
    setConfirmClose(true);
  };

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(content);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      /* pano erişimi yoksa sessizce geç */
    }
  };

  const handleEditorKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
      e.preventDefault();
      void save();
    }
  };

  if (!artifact) return null;

  return (
    <aside className="artifact-panel" aria-label="Artifact paneli">
      <header className="artifact-header">
        <div className="artifact-titles">
          <span className="artifact-name">{fileName(artifact.path)}</span>
          <span className="artifact-path" title={artifact.path}>
            {artifact.path}
          </span>
        </div>
        <div className="artifact-actions">
          <SendToBotButton
            bots={bots}
            onSend={(botId) => onSendToBot?.(botId, buildHandoffMessage({ kind: "file", source: artifact.path, content }))}
          />
          <button type="button" className="btn-secondary" onClick={() => void copy()}>
            {copied ? "Kopyalandı" : "Kopyala"}
          </button>
          {editable && (
            <button
              type="button"
              className="btn-primary"
              disabled={!dirty || saving || loading}
              title="Kaydet (Ctrl/Cmd+S)"
              onClick={() => void save()}
            >
              Kaydet
            </button>
          )}
          <button
            type="button"
            className="icon-btn"
            aria-label="Paneli kapat"
            title="Kapat"
            onClick={requestClose}
          >
            ×
          </button>
        </div>
      </header>

      {conflict && (
        <div className="artifact-notice artifact-conflict" data-kind="conflict" role="alert">
          <span>
            Dosya diskte değişti. Düzenlemen kaydedilmedi; diskteki hâl yüklensin mi, yoksa üzerine
            yazılsın mı?
          </span>
          <button
            type="button"
            className="btn-secondary"
            onClick={() => {
              setFile(conflict);
              setDraft(conflict.content);
              setConflict(null);
            }}
          >
            Disktekini yükle
          </button>
          <button
            type="button"
            className="btn-secondary"
            disabled={saving}
            onClick={() => void persist(conflict, draftRef.current)}
          >
            Yine de kaydet
          </button>
        </div>
      )}
      {!conflict && notice && (
        <div
          className="artifact-notice"
          data-kind={notice.kind}
          role={notice.kind === "error" ? "alert" : "status"}
        >
          {notice.text}
        </div>
      )}

      {editable ? (
        loading && !file ? (
          <div className="artifact-content" role="status">
            Yükleniyor…
          </div>
        ) : file ? (
          <textarea
            className={`artifact-editor${dirty ? " dirty" : ""}`}
            aria-label="Dosya içeriği"
            spellCheck={false}
            value={draft}
            disabled={saving}
            onChange={(e) => {
              setDraft(e.target.value);
              setNotice(e.target.value === file.content ? null : { kind: "dirty", text: "Kaydedilmemiş değişiklik" });
            }}
            onKeyDown={handleEditorKeyDown}
          />
        ) : null
      ) : (
        <pre className="artifact-content">{artifact.content}</pre>
      )}

      {confirmClose && (
        <div className="artifact-confirm-backdrop" role="presentation">
          <div className="artifact-confirm" role="dialog" aria-modal="true" aria-label="Kaydedilmemiş değişiklik">
            <p>
              <strong>{fileName(artifact.path)}</strong> dosyasında kaydedilmemiş değişiklik var. Kapatılmadan
              önce kaydedilsin mi?
            </p>
            <div className="artifact-actions">
              <button
                type="button"
                className="btn-primary"
                disabled={saving}
                onClick={() => {
                  void save().then((ok) => {
                    if (!ok) {
                      setConfirmClose(false);
                      return;
                    }
                    setConfirmClose(false);
                    onCloseRef.current();
                  });
                }}
              >
                Kaydet ve kapat
              </button>
              <button
                type="button"
                className="btn-secondary"
                onClick={() => {
                  if (file) drafts.current.delete(file.path);
                  setConfirmClose(false);
                  onCloseRef.current();
                }}
              >
                Kaydetmeden kapat
              </button>
              <button type="button" className="btn-secondary" onClick={() => setConfirmClose(false)}>
                İptal
              </button>
            </div>
          </div>
        </div>
      )}
    </aside>
  );
}
