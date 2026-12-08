'use client';

import { useState, type JSX } from 'react';
import { FileCode2, FilePlus2, Save, Terminal, X } from 'lucide-react';
import { cn } from 'cn';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import type { WorkspaceFileEntry } from '@/lib/prototypes';

export interface PrototypeCodeDrawerProps {
  open: boolean;
  files: readonly WorkspaceFileEntry[];
  activeFile: string;
  editorContent: string;
  loadingFile: boolean;
  busyBoot: boolean;
  savingSnapshot: boolean;
  logs: string;
  onClose: () => void;
  onSelectFile: (path: string) => void;
  onCreateFile: (relativeOrFullPath: string) => Promise<void>;
  onEditorChange: (nextValue: string) => void;
  onSaveNow: () => Promise<void>;
  onClearLogs: () => void;
}

export function PrototypeCodeDrawer({
  open,
  files,
  activeFile,
  editorContent,
  loadingFile,
  busyBoot,
  savingSnapshot,
  logs,
  onClose,
  onSelectFile,
  onCreateFile,
  onEditorChange,
  onSaveNow,
  onClearLogs,
}: PrototypeCodeDrawerProps): JSX.Element | null {
  const [addingFile, setAddingFile] = useState(false);
  const [newFileName, setNewFileName] = useState('');
  const [logsExpanded, setLogsExpanded] = useState(true);

  if (!open) return null;

  const editableFiles = files.filter((entry) => entry.type === 'file');

  async function submitNewFile() {
    const trimmed = newFileName.trim();
    if (!trimmed) return;
    await onCreateFile(trimmed);
    setNewFileName('');
    setAddingFile(false);
  }

  return (
    <aside
      aria-label="Inspect code and runtime logs"
      data-testid="prototype-code-drawer"
      className="absolute inset-y-0 right-0 z-20 flex w-full max-w-2xl flex-col border-l border-border bg-background shadow-xl"
    >
      {/* Drawer Header */}
      <div className="flex flex-none items-center justify-between gap-2 border-b border-border bg-surface-inset/50 px-3 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <span className="t-label text-[10px]">Code &amp; Logs</span>
          <span className="truncate font-mono text-[11px] text-ink-muted">
            {activeFile.replace(/^\/workspace\//, '')}
          </span>
        </div>

        <div className="flex items-center gap-1.5">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={busyBoot || savingSnapshot}
            onClick={() => void onSaveNow()}
            className="h-7 gap-1 px-2 text-xs"
          >
            <Save size={12} />
            <span>{savingSnapshot ? 'Saving…' : 'Save'}</span>
          </Button>
          <Button
            type="button"
            variant={logsExpanded ? 'secondary' : 'ghost'}
            size="sm"
            aria-expanded={logsExpanded}
            onClick={() => setLogsExpanded((prev) => !prev)}
            className="h-7 gap-1 px-2 text-xs"
          >
            <Terminal size={12} />
            <span>Logs</span>
          </Button>
          <button
            type="button"
            aria-label="Close code and logs drawer"
            onClick={onClose}
            className="inline-flex size-7 cursor-pointer items-center justify-center rounded-md text-ink-muted transition-colors hover:bg-muted hover:text-foreground"
          >
            <X size={14} />
          </button>
        </div>
      </div>

      {/* File Tree + Source Editor */}
      <div className="grid min-h-0 flex-1 grid-cols-1 sm:grid-cols-[11rem_minmax(0,1fr)]">
        <div
          aria-label="Prototype files"
          className="flex min-h-0 flex-col border-b border-border bg-surface-inset/40 sm:border-r sm:border-b-0"
        >
          <div className="flex items-center justify-between px-2.5 py-1.5">
            <span className="t-label text-[10px]">Files</span>
            <button
              type="button"
              aria-label="New file"
              title="New file"
              onClick={() => setAddingFile((prev) => !prev)}
              className="inline-flex size-6 items-center justify-center rounded-sm text-ink-muted hover:bg-muted hover:text-foreground"
            >
              <FilePlus2 size={13} />
            </button>
          </div>

          {addingFile ? (
            <div className="border-b border-border p-2">
              <Input
                aria-label="New file path"
                placeholder="src/Counter.tsx"
                value={newFileName}
                onChange={(event) => setNewFileName(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault();
                    void submitNewFile();
                  } else if (event.key === 'Escape') {
                    setAddingFile(false);
                    setNewFileName('');
                  }
                }}
                className="h-7 font-mono text-[11px]"
              />
            </div>
          ) : null}

          <ul className="max-h-28 overflow-y-auto p-1 sm:max-h-none sm:flex-1">
            {editableFiles.map((entry) => {
              const selected = entry.path === activeFile;
              return (
                <li key={entry.path}>
                  <button
                    type="button"
                    onClick={() => onSelectFile(entry.path)}
                    className={cn(
                      'flex w-full items-center gap-1.5 rounded-sm px-2 py-1 text-left font-mono text-[11px] transition-colors',
                      selected
                        ? 'bg-accent font-semibold text-foreground'
                        : 'text-ink-muted hover:bg-muted hover:text-foreground',
                    )}
                  >
                    <FileCode2 size={12} className="flex-none" />
                    <span className="truncate">{entry.relativePath}</span>
                  </button>
                </li>
              );
            })}
          </ul>
        </div>

        <div className="flex min-h-0 min-w-0 flex-col bg-background">
          {loadingFile ? (
            <div className="border-b border-border px-3 py-1 font-mono text-[11px] text-ink-muted">
              Loading…
            </div>
          ) : null}
          <textarea
            aria-label="Source code editor"
            spellCheck={false}
            value={editorContent}
            disabled={busyBoot || loadingFile}
            onChange={(event) => onEditorChange(event.target.value)}
            onKeyDown={(event) => {
              if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
                event.preventDefault();
                void onSaveNow();
                return;
              }
              if (event.key === 'Tab') {
                event.preventDefault();
                const target = event.currentTarget;
                const start = target.selectionStart;
                const end = target.selectionEnd;
                const updated = `${editorContent.slice(0, start)}  ${editorContent.slice(end)}`;
                onEditorChange(updated);
                requestAnimationFrame(() => {
                  target.selectionStart = start + 2;
                  target.selectionEnd = start + 2;
                });
              }
            }}
            className="min-h-0 w-full flex-1 resize-none bg-background p-3 font-mono text-[12.5px] leading-relaxed text-foreground focus:outline-hidden disabled:opacity-60"
          />
        </div>
      </div>

      {/* Collapsible Container Output Logs */}
      {logsExpanded ? (
        <section
          aria-label="Runtime logs"
          className="flex h-36 flex-none flex-col border-t border-border bg-surface-inset"
        >
          <div className="flex items-center justify-between border-b border-border px-3 py-1">
            <span className="t-label text-[10px]">Container output</span>
            <button
              type="button"
              onClick={onClearLogs}
              className="text-[11px] text-ink-muted hover:text-foreground"
            >
              Clear
            </button>
          </div>
          <pre className="min-h-0 flex-1 overflow-auto p-3 font-mono text-[11px] leading-relaxed whitespace-pre-wrap text-foreground">
            {logs || 'No output yet.'}
          </pre>
        </section>
      ) : null}
    </aside>
  );
}
