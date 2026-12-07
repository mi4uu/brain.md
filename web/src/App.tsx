import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import { EditorView } from "@codemirror/view";
import { api, ConflictError } from "./api/client";
import type { Backlink, TreeData } from "./api/types";
import { FileTree } from "./components/FileTree";
import { Editor } from "./components/Editor";
import { Preview, type PreviewHandle } from "./components/Preview";
import { PropertiesPanel } from "./components/properties/PropertiesPanel";
import { minimalChange } from "./properties/model";
import { phoneViewFor } from "./lib/phone-view";
import { Backlinks } from "./components/Backlinks";
import { Related } from "./components/Related";
import type { RelatedHit } from "./api/client";
import { CommandBar } from "./components/CommandBar";
import { Outline } from "./components/Outline";
import { Settings } from "./components/Settings";
import { TasksView } from "./components/TasksView";
import { GraphView } from "./components/GraphView";
import { LocalGraph } from "./components/LocalGraph";
import { TrashView } from "./components/TrashView";
import { ChangesView } from "./components/ChangesView";
import { useChanges, UnseenPathsContext } from "./changes/useChanges";
import { relativeTime } from "./changes/model";
import { EditorToolbar } from "./components/EditorToolbar";
import { HistoryPanel } from "./components/HistoryPanel";
import { IconPicker } from "./components/IconPicker";
import { SyncConnector } from "./components/SyncConnector";
import { gitApi, type GitStatus } from "./api/git";
import { metaApi, type FolderMeta } from "./api/meta";
import { isMediaName } from "./renderer/render";
import type { BaseHost } from "./bases/host";
import { fenceEdit } from "./bases/edit";
import { caseInsensitiveExists } from "./bases/new-note";
import { emitBaseRefresh } from "./bases/store";
import {
  MenuIcon,
  MoonIcon,
  PlusIcon,
  SearchIcon,
  FileSearchIcon,
  SettingsIcon,
  ChangesIcon,
  BrandMark,
  LogOutIcon,
  StarIcon,
  SunIcon,
  CalendarIcon,
  EyeIcon,
  PenIcon,
  ColumnsIcon,
  TagIcon,
  CheckSquareIcon,
  GraphIcon,
  TrashIcon,
  HistoryIcon,
  GitCommitIcon,
  FlagIcon,
  FilePlusIcon,
  FolderPlusIcon,
} from "./components/Icons";
import { useTheme } from "./hooks/useTheme";
import { useMediaQuery } from "./hooks/useMediaQuery";
import { useLocal } from "./state/store";
import { settingsApi, type AppSettings } from "./api/settings";
import { useDebouncedSave } from "./hooks/useDebouncedSave";
import { TooltipProvider } from "./components/ui/tooltip";
import { Toaster } from "./components/ui/toaster";
import { Tabs, TabsList, TabsTrigger } from "./components/ui/tabs";
import { Tooltip, TooltipContent, TooltipTrigger } from "./components/ui/tooltip";
import { toast as showToast } from "./components/ui/use-toast";
import { ToastAction, type ToastActionElement } from "./components/ui/toast";
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
} from "./components/ui/accordion";
import {
  useSidebarSections,
  type SidebarSectionId,
} from "./hooks/useSidebarSections";
import { validateBasename } from "./lib/validate";
import { applyEdit, tableEdit } from "./tables/apply";
import { dispatchTableEdit } from "./tables/cm";
import type { LineRange, MdTable } from "./tables/md-table";
import { extractTagsFromMd, insertFrontmatterTag } from "./lib/tags";
import { useAuth } from "./hooks/useAuth";
import { signedInAs } from "./auth/api";
import { LinkResolver } from "./lib/link-resolve";
import { LoginDialog } from "./components/LoginDialog";
import { CreateNoteDialog } from "./components/CreateNoteDialog";
import { FolderPermsDialog } from "./components/FolderPermsDialog";
import { AboutDialog } from "./components/AboutDialog";
import {
  Cross2Icon,
  DotsHorizontalIcon,
  HeartFilledIcon,
  InfoCircledIcon,
} from "@radix-ui/react-icons";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from "./components/ui/dropdown-menu";
import "./styles/tw.css";
import "./styles/tokens.css";
import "./styles/global.css";
import "./styles/layout.css";
import "./styles/tree.css";
import "./styles/editor.css";
import "./styles/preview.css";
import "./styles/tables.css";
import "./styles/panels.css";
import "./styles/toolbar.css";
import "./styles/history.css";
import "./styles/graph.css";
import "./styles/changes.css";
import "./styles/properties.css";
import "./styles/bases.css";
import "./styles/hljs.css";
import "katex/dist/katex.min.css";

type DesktopView = "split" | "edit" | "preview";
const NEXT_DESKTOP_VIEW: Record<DesktopView, DesktopView> = {
  split: "edit",
  edit: "preview",
  preview: "split",
};
const LAYOUT_OPTIONS: { view: DesktopView; label: string; icon: React.ReactNode }[] = [
  { view: "edit", label: "Editor", icon: <PenIcon /> },
  { view: "preview", label: "Preview", icon: <EyeIcon /> },
  { view: "split", label: "Both", icon: <ColumnsIcon /> },
];
const MOD_KEY = /Mac|iPhone|iPad/.test(navigator.userAgent) ? "⌘" : "Ctrl+";

export function App() {
  const { theme, setTheme, resolved } = useTheme();
  const auth = useAuth();
  const refreshAuth = auth.refresh;
  const isMobile = useMediaQuery("(max-width: 840px)");
  const [tree, setTree] = useState<TreeData>({ folders: [], notes: [] });
  const [path, setPath] = useState<string | null>(null);
  const [content, setContent] = useState("");
  const pathRef = useRef<string | null>(null);
  useEffect(() => {
    pathRef.current = path;
  }, [path]);
  // Revision of the currently open note, from the last GET/PUT response.
  // Sent back as baseRevision on the next PUT; servers that don't send a
  // revision yet leave this undefined, which skips the conflict check.
  const noteRevisionRef = useRef<string | undefined>(undefined);
  const [backlinks, setBacklinks] = useState<Backlink[]>([]);
  type RelatedState =
    | { kind: "idle" }
    | { kind: "loading" }
    | { kind: "disabled" }
    | { kind: "error"; message: string }
    | { kind: "ready"; hits: RelatedHit[] };
  const [relatedState, setRelatedState] = useState<RelatedState>({ kind: "idle" });
  const [drawerOpen, setDrawerOpen] = useState(false);
  // Desktop layout: both panes, editor only, or preview only. Persisted per device.
  const [storedView, setDesktopView] = useLocal<DesktopView>("brain.desktopView", "split");
  // Stored value is untrusted (null, garbage, "constructor"…): accept only known layouts.
  const desktopView: DesktopView = storedView === "edit" || storedView === "preview" ? storedView : "split";
  const [mobileView, setMobileView] = useState<"edit" | "preview">(() => phoneViewFor(desktopView));
  // Crossing into phone width must not keep a stale tab (it used to flip to edit).
  useEffect(() => {
    if (isMobile) setMobileView(phoneViewFor(desktopView));
  }, [isMobile, desktopView]);
  // openNote reads this ref so its identity does not change with the layout.
  const desktopViewRef = useRef(desktopView);
  desktopViewRef.current = desktopView;
  const cycleDesktopView = useCallback(() => {
    setDesktopView(NEXT_DESKTOP_VIEW[desktopView]);
  }, [desktopView, setDesktopView]);
  // The switch remounts in the other pane head when preview-only is picked
  // or left, so keyboard focus has to follow it to the new copy.
  const refocusLayoutSwitch = useRef(false);
  const pickDesktopView = useCallback(
    (view: DesktopView) => {
      if (view === desktopView) return;
      const active = document.activeElement;
      refocusLayoutSwitch.current = active instanceof HTMLElement && active.closest(".layout-switch") !== null;
      setDesktopView(view);
    },
    [desktopView, setDesktopView],
  );
  // Lives in the first visible pane head: the editor head in split and
  // editor-only, the preview head in preview-only.
  const layoutSwitch = isMobile ? null : (
    <div className="layout-switch">
      <div className="layout-seg" role="group" aria-label="Layout">
        {LAYOUT_OPTIONS.map((o) => (
          <button
            key={o.view}
            type="button"
            className="layout-opt"
            aria-pressed={desktopView === o.view}
            aria-label={o.label}
            title={o.label}
            onClick={() => pickDesktopView(o.view)}
          >
            {o.icon}
            <span className="layout-opt-label">{o.label}</span>
          </button>
        ))}
      </div>
      <kbd className="layout-key" title="Cycle layout">
        {MOD_KEY}\
      </kbd>
    </div>
  );
  const [cmd, setCmd] = useState<"search" | "switcher" | null>(null);
  const [settings, setSettings] = useState<AppSettings>({
    version: 1,
    bookmarks: [],
    dailyDir: "Journal",
    git: { autocommit: true, debounceMs: 15000 },
  });
  const bookmarks = settings.bookmarks;
  const dailyDir = settings.dailyDir;
  const [showHidden, setShowHidden] = useState<boolean>(() => {
    try {
      return localStorage.getItem("brain.showHidden") === "1";
    } catch {
      return false;
    }
  });
  const toggleShowHidden = useCallback(() => {
    setShowHidden((v) => {
      try {
        localStorage.setItem("brain.showHidden", v ? "0" : "1");
      } catch {
        // per-browser preference only
      }
      return !v;
    });
  }, []);
  const [showSettings, setShowSettings] = useState(false);
  const [showTasks, setShowTasks] = useState(false);
  const [showGraph, setShowGraph] = useState(false);
  const changes = useChanges(showHidden);
  const [showChanges, setShowChanges] = useState(false);
  // A link to a note or tag wins over the Changes start screen.
  const deepLinkAtLoad = useRef(
    window.location.hash.startsWith("#/note/") || window.location.hash.startsWith("#/tag/"),
  );
  const startDecided = useRef(false);
  const ownHashRef = useRef<string | null>(null);
  useEffect(() => {
    if (startDecided.current || !changes.loaded || changes.error) return;
    startDecided.current = true;
    if (!deepLinkAtLoad.current && changes.unseenCount > 0) setShowChanges(true);
  }, [changes.loaded, changes.error, changes.unseenCount]);
  const [showTrash, setShowTrash] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  const [gitStatus, setGitStatus] = useState<GitStatus | null>(null);
  const [folderMeta, setFolderMeta] = useState<FolderMeta>({ version: 1, icons: {}, colors: {} });
  const [iconPickerPath, setIconPickerPath] = useState<string | null>(null);
  const [permsPath, setPermsPath] = useState<string | null>(null);
  const [showAbout, setShowAbout] = useState(false);
  const sidebar = useSidebarSections(
    ["bookmarks", "vault", "tags", "outline", "backlinks", "graph", "related"],
    {
      bookmarks: false,
      vault: true,
      tags: false,
      outline: false,
      backlinks: false,
      graph: false,
      related: false,
    },
  );
  const setToast = (msg: string | null) => {
    if (!msg) return;
    const variant = /fail/i.test(msg) ? "danger" : "default";
    showToast({ description: msg, variant });
  };
  const [tagFilter, setTagFilter] = useState<string | null>(null);
  const [tags, setTags] = useState<Array<{ tag: string; count: number }>>([]);
  const currentDocTags = useMemo(
    () => (path ? extractTagsFromMd(content) : new Set<string>()),
    [content, path],
  );
  const editorViewRef = useRef<EditorView | null>(null);
  const contentRef = useRef(content);
  useEffect(() => {
    contentRef.current = content;
  }, [content]);
  // Property edits from the panel. With the editor mounted they are one
  // CodeMirror transaction over the changed bytes, so undo, autosave, the
  // status chip and base_revision behave as for typing; without it the
  // content state is edited directly.
  const editContent = useCallback((edit: (current: string) => string) => {
    const view = editorViewRef.current;
    const current = view ? view.state.doc.toString() : contentRef.current;
    const next = edit(current);
    if (view) {
      const change = minimalChange(current, next);
      if (change) view.dispatch({ changes: change, userEvent: "input.properties" });
    } else if (next !== current) {
      setContent(next);
    }
  }, []);
  // "Fix in source": show the editor if it is hidden, then put the cursor in
  // the frontmatter.
  const focusFrontmatter = useCallback(
    (offset: number) => {
      if (isMobile) setMobileView("edit");
      else if (desktopView === "preview") setDesktopView("split");
      window.setTimeout(() => {
        const view = editorViewRef.current;
        if (!view) return;
        view.dispatch({ selection: { anchor: Math.min(offset, view.state.doc.length) }, scrollIntoView: true });
        view.focus();
      }, 50);
    },
    [isMobile, desktopView, setDesktopView],
  );
  // The panel lives above the preview; when the preview is hidden (editor
  // only, or the mobile Edit tab) it moves above the editor instead.
  const previewShown = isMobile ? mobileView === "preview" : desktopView !== "edit";
  const propsPanel = (variant: "preview" | "editor") =>
    path && !tagFilter ? (
      <PropertiesPanel
        key={path}
        variant={variant}
        notePath={path}
        content={content}
        onEdit={editContent}
        onFixInSource={focusFrontmatter}
        onNotice={setToast}
      />
    ) : null;
  const uploadInputRef = useRef<HTMLInputElement | null>(null);
  const previewHandleRef = useRef<PreviewHandle | null>(null);
  const mainRef = useRef<HTMLElement | null>(null);
  const syncLockRef = useRef<number>(0);
  const flushSaveRef = useRef<() => Promise<void>>(async () => {});
  const resetBaselineRef = useRef<(content: string) => void>(() => {});
  const [activeLine, setActiveLine] = useState<number>(1);
  void resolved;

  const cursorAnchorY = useCallback((): number | undefined => {
    const v = editorViewRef.current;
    if (!v) return undefined;
    const head = v.state.selection.main.head;
    const coords = v.coordsAtPos(head);
    if (!coords) return undefined;
    const rect = v.scrollDOM.getBoundingClientRect();
    return Math.max(0, coords.top - rect.top);
  }, []);

  const onEditorCursorLine = useCallback((line: number) => {
    previewHandleRef.current?.setActiveLine(line);
    setActiveLine(line);
    if (Date.now() < syncLockRef.current) return;
    syncLockRef.current = Date.now() + 180;
    previewHandleRef.current?.scrollToLine(line, {
      behavior: "smooth",
      anchorY: cursorAnchorY(),
    });
  }, [cursorAnchorY]);

  const onEditorScrollLine = useCallback((line: number) => {
    if (Date.now() < syncLockRef.current) return;
    syncLockRef.current = Date.now() + 180;
    previewHandleRef.current?.scrollToLine(line, {
      behavior: "auto",
      anchorY: cursorAnchorY(),
    });
  }, [cursorAnchorY]);

  const onPreviewScrollLine = useCallback((line: number) => {
    if (Date.now() < syncLockRef.current) return;
    const v = editorViewRef.current;
    if (!v) return;
    const docLine = Math.max(1, Math.min(v.state.doc.lines, line));
    const lineObj = v.state.doc.line(docLine);
    syncLockRef.current = Date.now() + 180;
    v.dispatch({
      effects: undefined,
      selection: undefined,
    });
    // scroll without moving cursor
    const block = v.lineBlockAt(lineObj.from);
    v.scrollDOM.scrollTo({ top: block.top, behavior: "auto" });
  }, []);

  const onOutlineJump = useCallback((line: number) => {
    const v = editorViewRef.current;
    if (!v) return;
    const docLine = Math.max(1, Math.min(v.state.doc.lines, line));
    const lineObj = v.state.doc.line(docLine);
    syncLockRef.current = Date.now() + 250;
    v.dispatch({
      selection: { anchor: lineObj.from },
      effects: EditorView.scrollIntoView(lineObj.from, { y: "start", yMargin: 24 }),
    });
    v.focus();
    previewHandleRef.current?.setActiveLine(line);
    previewHandleRef.current?.scrollToLine(line, { behavior: "smooth" });
  }, []);

  const onPreviewSelectLine = useCallback((line: number) => {
    const v = editorViewRef.current;
    if (!v) return;
    const docLine = Math.max(1, Math.min(v.state.doc.lines, line));
    const lineObj = v.state.doc.line(docLine);
    syncLockRef.current = Date.now() + 250;
    v.dispatch({
      selection: { anchor: lineObj.from },
      effects: EditorView.scrollIntoView(lineObj.from, { y: "center", yMargin: 24 }),
    });
    v.focus();
    previewHandleRef.current?.setActiveLine(line);
  }, []);

  const onEditTable = useCallback(
    (range: LineRange, fn: (t: MdTable) => MdTable) => {
      const v = editorViewRef.current;
      if (v) return dispatchTableEdit(v, range, fn);
      let applied = false;
      editContent((cur) => {
        const edit = tableEdit(cur, range, fn);
        applied = edit !== null;
        return edit ? applyEdit(cur, edit) : cur;
      });
      return applied;
    },
    [editContent],
  );

  const basenames = useMemo(
    () =>
      Array.from(
        new Set(
          tree.notes.map((p) => {
            const base = p.split("/").pop() ?? p;
            return base.replace(/\.md$/, "");
          }),
        ),
      ).sort(),
    [tree.notes],
  );

  const [aliasMap, setAliasMap] = useState<Record<string, string[]>>({});

  const basenameCounts = useMemo(() => {
    const m: Record<string, number> = {};
    for (const p of tree.notes) {
      const bn = (p.split("/").pop() ?? p).replace(/\.md$/, "").toLowerCase();
      m[bn] = (m[bn] ?? 0) + 1;
    }
    return m;
  }, [tree.notes]);

  // Same resolver as the server's backlinks and graph, so a click lands
  // where the backlinks panel says the link points.
  const linkResolver = useMemo(() => {
    const aliasesOf = new Map<string, string[]>();
    for (const [alias, paths] of Object.entries(aliasMap)) {
      for (const p of paths) aliasesOf.set(p, [...(aliasesOf.get(p) ?? []), alias]);
    }
    return new LinkResolver(
      tree.notes.map((p) => ({
        path: p,
        basenameLower: (p.split("/").pop() ?? p).replace(/\.md$/i, "").toLowerCase(),
        aliases: aliasesOf.get(p) ?? [],
      })),
    );
  }, [tree.notes, aliasMap]);

  const resolveWikilink = useCallback(
    (target: string, fromPath?: string): string | null =>
      target ? (linkResolver.resolve(fromPath ?? path ?? "", target) ?? null) : null,
    [linkResolver, path],
  );

  const refreshTree = useCallback(async () => {
    try {
      const t = await api.tree();
      setTree(t);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      // Signed out or the session expired: re-check auth so the login
      // dialog opens instead of a toast over an empty tree.
      if (msg.startsWith("401")) void refreshAuth();
      else setToast(`Load failed: ${msg}`);
    }
    try {
      const r = await fetch("/api/tags");
      if (r.ok) {
        const items = (await r.json()) as Array<{ tag: string; count: number }>;
        items.sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));
        setTags(items);
      }
    } catch {
      // tags optional; silent fail
    }
  }, [refreshAuth]);

  const refreshAliases = useCallback(async () => {
    try {
      const r = await fetch("/api/aliases");
      if (r.ok) {
        setAliasMap((await r.json()) as Record<string, string[]>);
      }
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    void refreshAliases();
  }, [refreshAliases]);

  useEffect(() => {
    void refreshTree();
  }, [refreshTree]);

  const refreshGit = useCallback(async () => {
    try {
      setGitStatus(await gitApi.status());
    } catch {
      setGitStatus(null);
    }
  }, []);

  const refreshMeta = useCallback(async () => {
    try {
      setFolderMeta(await metaApi.get());
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    void refreshMeta();
  }, [refreshMeta]);

  useEffect(() => {
    void refreshGit();
    const id = window.setInterval(() => void refreshGit(), 8000);
    return () => window.clearInterval(id);
  }, [refreshGit]);

  const doCommit = useCallback(async () => {
    const message = prompt("Commit message", "manual");
    if (message === null) return;
    try {
      await flushSaveRef.current();
      const res = await gitApi.commit(message.trim() || "manual");
      setToast(res.sha ? `Committed ${res.sha.slice(0, 7)}` : "Nothing to commit");
      void refreshGit();
    } catch (e) {
      setToast(`Commit failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }, [refreshGit]);

  const doCheckpoint = useCallback(async () => {
    const message = prompt("Checkpoint name", "milestone");
    if (message === null) return;
    try {
      await flushSaveRef.current();
      const res = await gitApi.checkpoint(message.trim() || "checkpoint");
      setToast(res.sha ? `Checkpoint ${res.tag}` : "Nothing to checkpoint");
      void refreshGit();
    } catch (e) {
      setToast(`Checkpoint failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }, [refreshGit]);

  useEffect(() => {
    function onHash() {
      const h = window.location.hash;
      // openNote() already did the work for a hash it set itself.
      if (h === ownHashRef.current) {
        ownHashRef.current = null;
        return;
      }
      if (h.startsWith("#/note/")) {
        const rest = decodeURI(h.slice("#/note/".length));
        // split a single trailing #<slug> off the path
        let p = rest;
        let slug: string | undefined;
        const lastHash = rest.lastIndexOf("#");
        if (lastHash > 0) {
          p = rest.slice(0, lastHash);
          slug = rest.slice(lastHash + 1);
        }
        if (p) openNote(p, { headingSlug: slug });
      } else if (h.startsWith("#/tag/")) {
        const tag = decodeURIComponent(h.slice("#/tag/".length));
        // The sidebar tag list is a real <a href>, so the browser has
        // already moved the hash by the time this runs.
        void (async () => {
          if (!(await leaveNote())) {
            revertHash();
            return;
          }
          setTagFilter(tag);
          setPath(null);
          setContent("");
        })();
      }
    }
    window.addEventListener("hashchange", onHash);
    onHash();
    // No note in the URL: open the homepage, once settings are in.
    if (!window.location.hash.startsWith("#/note/") && !window.location.hash.startsWith("#/tag/")) {
      void settingsApi
        .get()
        .then((s) => {
          // The homepage opens behind the Changes start screen, not over it.
          if (s.homepage && !window.location.hash) openNote(s.homepage, { keepChanges: true });
        })
        .catch(() => {});
    }
    return () => window.removeEventListener("hashchange", onHash);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Single gate for every way of leaving the active note: tag nav, home,
  // rename, delete, opening another note, anything else. Flushes a dirty
  // buffer first; on failure onSave has already surfaced the error (or
  // conflict) toast, so the caller keeps the old buffer and stays put
  // instead of navigating away from an edit that didn't make it to disk.
  const leaveNote = useCallback(async (): Promise<boolean> => {
    try {
      await flushSaveRef.current();
      return true;
    } catch {
      return false;
    }
  }, []);

  // The hash can move before this runs (a wikilink sets it directly, a
  // real `<a href="#/...">` navigates on click before React sees it). Put
  // it back to match what's still on screen when a navigation is aborted.
  const revertHash = useCallback(() => {
    const cur = pathRef.current;
    const want = cur ? `#/note/${encodeURI(cur)}` : "";
    if (window.location.hash !== want) window.location.hash = want;
  }, []);

  const openNote = useCallback(
    async (p: string, opts?: { headingSlug?: string; keepChanges?: boolean; edit?: boolean }): Promise<boolean> => {
      if (!(await leaveNote())) {
        revertHash();
        return false;
      }
      try {
        const data = await api.readNote(p);
        noteRevisionRef.current = data.revision;
        setPath(p);
        setContent(data.content);
        setTagFilter(null);
        // On a phone a note opens for reading; new and daily notes open for writing.
        setMobileView(opts?.edit ? "edit" : phoneViewFor(desktopViewRef.current));
        if (!opts?.keepChanges) setShowChanges(false);
        const want = `#/note/${encodeURI(p)}${opts?.headingSlug ? `#${opts.headingSlug}` : ""}`;
        if (window.location.hash !== want) {
          ownHashRef.current = want;
          window.location.hash = want;
          // If the browser fires no hashchange for it, do not let the mark
          // swallow a later, real navigation to the same note.
          setTimeout(() => {
            if (ownHashRef.current === want) ownHashRef.current = null;
          }, 500);
        }
        const bl = await api.backlinks(p);
        setBacklinks(bl);
        // V54: kick off the related fetch in parallel. The server responds
        // 503 immediately when RAG is disabled, so this stays cheap.
        setRelatedState({ kind: "loading" });
        api.related(p, 8).then((r) => {
          if (r.ok) setRelatedState({ kind: "ready", hits: r.hits });
          else if (r.code === "RAG_DISABLED")
            setRelatedState({ kind: "disabled" });
          else setRelatedState({ kind: "error", message: r.error });
        });
        if (opts?.headingSlug) {
          // jump to heading after content settles
          setTimeout(() => jumpToHeadingSlug(opts.headingSlug!, data.content), 60);
        }
        return true;
      } catch (e) {
        setToast(`Open failed: ${e instanceof Error ? e.message : String(e)}`);
        return false;
      }
    },
    [leaveNote, revertHash],
  );

  const jumpToHeadingSlug = useCallback((slug: string, body: string) => {
    const lines = body.split(/\r?\n/);
    let inFence = false;
    const seen = new Map<string, number>();
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i] ?? "";
      const trim = line.trim();
      if (trim.startsWith("```") || trim.startsWith("~~~")) {
        inFence = !inFence;
        continue;
      }
      if (inFence) continue;
      const m = line.match(/^(#{1,6})\s+(.+?)\s*$/);
      if (!m) continue;
      const text = (m[2] ?? "").trim();
      const base = text.toLowerCase().replace(/[^a-z0-9\s-]/g, "").trim().replace(/\s+/g, "-");
      const n = seen.get(base) ?? 0;
      const id = n > 0 ? `${base}-${n}` : base;
      seen.set(base, n + 1);
      if (id === slug) {
        const v = editorViewRef.current;
        if (v) {
          const docLine = i + 1;
          const lineObj = v.state.doc.line(Math.min(docLine, v.state.doc.lines));
          v.dispatch({
            selection: { anchor: lineObj.from },
            effects: EditorView.scrollIntoView(lineObj.from, { y: "start", yMargin: 24 }),
          });
        }
        previewHandleRef.current?.setActiveLine(i + 1);
        previewHandleRef.current?.scrollToLine(i + 1, { behavior: "smooth" });
        return;
      }
    }
  }, []);

  // Someone else (another tab, an MCP client) saved this note since we last
  // read or wrote it. Keep the local buffer either way: reload replaces it
  // with disk's version, overwrite forces our version onto disk.
  const reloadNoteFromDisk = useCallback(async (p: string) => {
    try {
      const data = await api.readNote(p);
      if (pathRef.current !== p) return;
      noteRevisionRef.current = data.revision;
      resetBaselineRef.current(data.content);
      setContent(data.content);
    } catch (e) {
      setToast(`Reload failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }, []);

  const overwriteNoteOnDisk = useCallback(async (p: string, c: string) => {
    try {
      const result = await api.writeNote(p, c);
      if (pathRef.current === p) noteRevisionRef.current = result.revision;
    } catch (e) {
      setToast(`Overwrite failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }, []);

  const showConflictToast = useCallback(
    (p: string, c: string) => {
      showToast({
        description: "This note changed elsewhere.",
        variant: "warn",
        action: (
          <div className="flex gap-2">
            <ToastAction altText="Reload from disk" onClick={() => void reloadNoteFromDisk(p)}>
              Reload
            </ToastAction>
            <ToastAction altText="Overwrite with my version" onClick={() => void overwriteNoteOnDisk(p, c)}>
              Overwrite
            </ToastAction>
          </div>
        ) as unknown as ToastActionElement,
      });
    },
    [reloadNoteFromDisk, overwriteNoteOnDisk],
  );

  const onSave = useCallback(
    async (p: string, c: string) => {
      try {
        const result = await api.writeNote(p, c, noteRevisionRef.current);
        noteRevisionRef.current = result.revision;
        emitBaseRefresh();
      } catch (e) {
        if (e instanceof ConflictError) showConflictToast(p, c);
        else setToast(`Save failed: ${e instanceof Error ? e.message : String(e)}`);
        throw e;
      }
      try {
        const bl = await api.backlinks(p);
        setBacklinks(bl);
      } catch {
        // ignore
      }
      void refreshAliases();
      // V54 / T137: surface up to 3 tag suggestions derived from the
      // frontmatter of the closest semantic neighbours. Whole pipeline
      // is best-effort and silent: any failure → no toast at all.
      void suggestTagsAfterSave(p, c);
    },
    [refreshAliases, showConflictToast],
  );

  const suggestTagsAfterSave = useCallback(
    async (p: string, c: string) => {
      const r = await api.related(p, 5).catch(() => null);
      if (!r || !r.ok || r.hits.length === 0) return;
      const currentTags = extractTagsFromMd(c);
      const seenPaths = new Set<string>();
      const neighbours = r.hits.filter((h) => {
        if (h.path === p) return false;
        if (seenPaths.has(h.path)) return false;
        seenPaths.add(h.path);
        return true;
      }).slice(0, 5);
      const counts = new Map<string, number>();
      await Promise.all(
        neighbours.map(async (h) => {
          const note = await api.readNote(h.path).catch(() => null);
          if (!note) return;
          for (const t of extractTagsFromMd(note.content)) {
            if (currentTags.has(t)) continue;
            counts.set(t, (counts.get(t) ?? 0) + 1);
          }
        }),
      );
      if (counts.size === 0) return;
      const top = [...counts.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 3)
        .map(([t]) => t);
      if (top.length === 0) return;
      const apply = (tag: string) => {
        setContent((cur) => insertFrontmatterTag(cur, tag));
      };
      showToast({
        title: "Suggested tags",
        description: (
          <div className="tag-suggest">
            {top.map((t) => (
              <button
                type="button"
                key={t}
                className="tag-suggest-btn"
                onClick={() => apply(t)}
              >
                #{t}
              </button>
            ))}
          </div>
        ),
      });
    },
    [],
  );

  const { status: saveStatus, flush, resetBaseline } = useDebouncedSave(content, path, onSave, 500);
  flushSaveRef.current = flush;
  resetBaselineRef.current = resetBaseline;

  const createNote = useCallback(
    async (parentDir: string) => {
      const name = prompt("New note name (no .md)", "Untitled");
      if (!name) return;
      const trimmed = name.trim();
      const err = validateBasename(trimmed);
      if (err) {
        setToast(`Invalid name: ${err}`);
        return;
      }
      const rel = (parentDir ? `${parentDir}/` : "") + `${trimmed}.md`;
      try {
        await api.writeNote(rel, `# ${trimmed}\n\n`);
        await refreshTree();
        await openNote(rel, { edit: true });
      } catch (e) {
        setToast(`Create failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    },
    [openNote, refreshTree],
  );

  // What ```base views in the preview need from the app. The ref keeps the
  // host stable, so Preview mounts views without re-rendering them, while it
  // still reads the latest path, tree and callbacks.
  const noteExists = useMemo(() => caseInsensitiveExists([...tree.notes, ...(tree.hiddenNotes ?? [])]), [tree]);
  const baseLatest = useRef({ path, noteExists, openNote, resolveWikilink, refreshTree });
  baseLatest.current = { path, noteExists, openNote, resolveWikilink, refreshTree };
  const baseHost = useMemo<BaseHost>(
    () => ({
      currentPath: () => baseLatest.current.path,
      edit: editContent,
      editFence: (startLine, mutate, expected) => {
        let found = false;
        editContent((text) => {
          const edit = fenceEdit(text, startLine, mutate, expected);
          if (!edit) return text;
          found = true;
          return applyEdit(text, edit);
        });
        return found;
      },
      openNote: (p) => void baseLatest.current.openNote(p),
      openLink: (target, from) => {
        const p = baseLatest.current.resolveWikilink(target, from);
        if (p) void baseLatest.current.openNote(p);
        else setToast(`No note named ${target}`);
      },
      noteExists: (p) => baseLatest.current.noteExists(p),
      createNote: async (p, c) => {
        try {
          await api.writeNote(p, c, undefined, { createOnly: true });
        } catch (e) {
          if (e instanceof ConflictError) return "exists";
          setToast(`Create failed: ${e instanceof Error ? e.message : String(e)}`);
          return "failed";
        }
        try {
          await baseLatest.current.refreshTree();
          await baseLatest.current.openNote(p, { edit: true });
        } catch (e) {
          setToast(`Created ${p}, but could not open it: ${e instanceof Error ? e.message : String(e)}`);
        }
        return "created";
      },
      toast: (m) => setToast(m),
    }),
    [editContent],
  );

  // [[link]] to a note that doesn't exist: ask, then create it. A bare name
  // goes next to the linking note (Obsidian's "same folder" default), a
  // path is taken as a vault path.
  const [missingNote, setMissingNote] = useState<string | null>(null);
  const askCreateMissing = useCallback(
    (target: string) => {
      const name = target.split("#")[0]!.split("^")[0]!.trim().replace(/\.md$/i, "").replace(/^\/+/, "");
      if (!name) return;
      const dir = !name.includes("/") && path?.includes("/") ? path.slice(0, path.lastIndexOf("/") + 1) : "";
      setMissingNote(`${dir}${name}.md`);
    },
    [path],
  );
  const createMissing = useCallback(async () => {
    if (!missingNote) return;
    const title = (missingNote.split("/").pop() ?? missingNote).replace(/\.md$/, "");
    const err = missingNote.split("/").map(validateBasename).find(Boolean);
    if (err) {
      setToast(`Invalid name: ${err}`);
      return;
    }
    const p = missingNote;
    try {
      await api.writeNote(p, `# ${title}\n\n`, undefined, { createOnly: true });
    } catch (e) {
      // Created by someone else since the tree was loaded: open theirs.
      if (!(e instanceof ConflictError)) {
        setToast(`Create failed: ${e instanceof Error ? e.message : String(e)}`);
        return;
      }
    }
    await refreshTree();
    setMissingNote(null);
    await openNote(p, { edit: true });
  }, [missingNote, openNote, refreshTree]);

  const createFolder = useCallback(
    async (parentDir: string) => {
      const name = prompt("New folder name");
      if (!name) return;
      const trimmed = name.trim();
      const err = validateBasename(trimmed);
      if (err) {
        setToast(`Invalid name: ${err}`);
        return;
      }
      const rel = (parentDir ? `${parentDir}/` : "") + trimmed;
      try {
        await api.mkdir(rel);
        await refreshTree();
      } catch (e) {
        setToast(`Create folder failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    },
    [refreshTree],
  );

  const renameItem = useCallback(
    async (p: string, isFolder: boolean) => {
      const cur = p.split("/").pop() ?? p;
      const curBase = isFolder ? cur : cur.replace(/\.md$/, "");
      const next = prompt(`Rename ${isFolder ? "folder" : "note"}`, curBase);
      if (!next || next === curBase) return;
      const trimmed = next.trim();
      const err = validateBasename(trimmed);
      if (err) {
        setToast(`Invalid name: ${err}`);
        return;
      }
      const dir = p.includes("/") ? p.slice(0, p.lastIndexOf("/") + 1) : "";
      const target = isFolder ? `${dir}${trimmed}` : `${dir}${trimmed}.md`;
      try {
        if (isFolder) {
          setToast("Folder rename not yet supported");
          return;
        }
        // Flush a dirty buffer before renaming, or the debounced save
        // fires later and writes to a path that no longer exists.
        if (path === p && !(await leaveNote())) return;
        const res = await api.rename(p, target);
        setToast(`Renamed (${res.totalReplacements} link${res.totalReplacements === 1 ? "" : "s"} patched)`);
        await refreshTree();
        if (path === p) await openNote(target);
      } catch (e) {
        setToast(`Rename failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    },
    [leaveNote, openNote, path, refreshTree],
  );

  const deleteItem = useCallback(
    async (p: string, isFolder: boolean) => {
      if (!confirm(`Move ${isFolder ? "folder" : "note"} "${p}" to trash?`)) return;
      try {
        // Flush first: deleting the open note shouldn't race its autosave,
        // and a failed flush means we stay rather than delete out from
        // under an edit that never made it to disk.
        if (path === p && !(await leaveNote())) return;
        if (isFolder) await api.deleteFolder(p);
        else await api.deleteNote(p);
        if (path === p) {
          setPath(null);
          setContent("");
        }
        await refreshTree();
      } catch (e) {
        setToast(`Delete failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    },
    [leaveNote, path, refreshTree],
  );

  const uploadMediaForCurrent = useCallback(
    async (file: File): Promise<string> => {
      if (!path) throw new Error("no active note");
      const res = await api.uploadMedia(path, file);
      return res.name;
    },
    [path],
  );

  const openDaily = useCallback(async () => {
    const today = new Date();
    const y = today.getFullYear();
    const m = String(today.getMonth() + 1).padStart(2, "0");
    const d = String(today.getDate()).padStart(2, "0");
    const name = `${y}-${m}-${d}`;
    const rel = `${dailyDir ? `${dailyDir}/` : ""}${name}.md`;
    try {
      await api.readNote(rel);
    } catch {
      await api.writeNote(rel, `# ${name}\n\n`);
      await refreshTree();
    }
    await openNote(rel, { edit: true });
  }, [dailyDir, openNote, refreshTree]);

  const refreshSettings = useCallback(async () => {
    try {
      const s = await settingsApi.get();
      setSettings(s);
    } catch {
      // ignore — fall back to defaults
    }
  }, []);

  useEffect(() => {
    void refreshSettings();
  }, [refreshSettings]);

  const updateSettings = useCallback(
    async (patch: Parameters<typeof settingsApi.patch>[0]) => {
      try {
        const s = await settingsApi.patch(patch);
        setSettings(s);
      } catch (e) {
        setToast(`Settings save failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    },
    [],
  );

  // Hide adds an exact rule (the note, or folder/**) to the vault's hidden
  // list; "Show again" removes that rule. A note hidden by a broader rule
  // or by `hidden: true` in its frontmatter says so instead.
  const setHidden = useCallback(
    async (p: string, isFolder: boolean, hide: boolean) => {
      const rule = isFolder ? `${p}/**` : p;
      const cur = settings.hidden ?? [];
      if (hide) {
        if (!cur.includes(rule)) await updateSettings({ hidden: [...cur, rule] });
      } else if (cur.includes(rule)) {
        await updateSettings({ hidden: cur.filter((g) => g !== rule) });
      } else {
        setToast(`${p} is hidden by a rule in Settings, Vault, or by "hidden: true" in the note`);
        return;
      }
      await refreshTree();
    },
    [settings.hidden, updateSettings, refreshTree],
  );


  const toggleBookmark = useCallback(() => {
    if (!path) return;
    const next = bookmarks.includes(path) ? bookmarks.filter((b) => b !== path) : [...bookmarks, path];
    void updateSettings({ bookmarks: next });
  }, [bookmarks, path, updateSettings]);

  const setDailyDir = useCallback(
    (dir: string) => {
      void updateSettings({ dailyDir: dir });
    },
    [updateSettings],
  );

  // keyboard shortcuts
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      const mod = e.metaKey || e.ctrlKey;
      if (mod && e.key.toLowerCase() === "o") {
        e.preventDefault();
        setCmd("switcher");
      } else if (mod && e.key.toLowerCase() === "p") {
        e.preventDefault();
        setCmd("search");
      } else if (mod && e.key.toLowerCase() === "s") {
        e.preventDefault();
        void flush();
      } else if (mod && e.shiftKey && e.key.toLowerCase() === "f") {
        e.preventDefault();
        setCmd("search");
      } else if (
        mod &&
        !e.altKey &&
        !e.shiftKey &&
        !e.isComposing &&
        !e.defaultPrevented &&
        !isMobile &&
        e.key === "\\"
      ) {
        // !altKey / !shiftKey: CodeMirror binds Mod-Alt-\ and Shift-Mod-\.
        // !defaultPrevented: the editor or a dialog already handled the key.
        // !isMobile: the mobile tabs own the layout there.
        e.preventDefault();
        // Holding the keys auto-repeats; one press = one layout step.
        if (!e.repeat) cycleDesktopView();
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [flush, cycleDesktopView, isMobile]);

  useEffect(() => {
    if (!refocusLayoutSwitch.current) return;
    refocusLayoutSwitch.current = false;
    mainRef.current?.querySelector<HTMLButtonElement>('.layout-switch [aria-pressed="true"]')?.focus();
  }, [desktopView]);

  const onFileInputChange = useCallback(
    async (e: React.ChangeEvent<HTMLInputElement>) => {
      const files = e.target.files;
      if (!files || files.length === 0 || !path) return;
      for (const f of Array.from(files)) {
        try {
          await uploadMediaForCurrent(f);
          const wikilink = isMediaName(f.name) ? `![[${f.name}]]` : `[[${f.name}]]`;
          setContent((c) => `${c}${c.endsWith("\n") ? "" : "\n"}${wikilink}\n`);
        } catch (err) {
          setToast(`Upload failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      e.target.value = "";
    },
    [path, uploadMediaForCurrent],
  );

  const [tagFilteredNotes, setTagFilteredNotes] = useState<string[] | null>(null);

  useEffect(() => {
    if (!tagFilter) {
      setTagFilteredNotes(null);
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const r = await fetch(`/api/tags/notes?tag=${encodeURIComponent(tagFilter)}`);
        if (!r.ok) throw new Error(`${r.status}`);
        const notes = (await r.json()) as string[];
        if (!cancelled) setTagFilteredNotes(notes);
      } catch {
        if (!cancelled) setTagFilteredNotes([]);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [tagFilter]);

  return (
    <TooltipProvider>
    <LoginDialog
      open={auth.configured && !auth.authenticated && !auth.loading}
      onLogin={auth.login}
      error={auth.error}
      loginMethods={auth.loginMethods}
    />
    <div className="shell">
      <header className="topbar">
        <button
          className="btn icon menu-btn"
          aria-label="Toggle navigation"
          onClick={() => setDrawerOpen((v) => !v)}
        >
          <MenuIcon />
        </button>
        <a
          href="#/"
          aria-label="brain.md home"
          className="brand"
          onClick={(e) => {
            e.preventDefault();
            void (async () => {
              if (!(await leaveNote())) return;
              setPath(null);
              setContent("");
              setTagFilter(null);
              if (window.location.hash !== "") window.location.hash = "";
            })();
          }}
        >
          <BrandMark />
          <span className="brand-name">
            brain<span className="brand-ext">.md</span>
          </span>
        </a>
        <span className="title">
          {showChanges ? (
            "Changes"
          ) : path ? (
            <span title={path.replace(/\.md$/, "")}>
              {path.includes("/") ? (
                <span className="title-dir">{path.slice(0, path.lastIndexOf("/") + 1)}</span>
              ) : null}
              {path.slice(path.lastIndexOf("/") + 1).replace(/\.md$/, "")}
            </span>
          ) : (
            ""
          )}
          {!showChanges && path && changes.latestByPath.get(path) ? (
            <button
              type="button"
              className="byline"
              onClick={() => setShowHistory(true)}
              title="Open history"
            >
              edited by {changes.latestByPath.get(path)!.actor} ·{" "}
              {relativeTime(changes.latestByPath.get(path)!.ts)}
            </button>
          ) : null}
        </span>
        <StatusChip
          hasNote={!!path}
          save={saveStatus}
          git={gitStatus}
          onRetrySave={() => void flush()}
          onRecord={async () => {
            try {
              await gitApi.flush();
            } catch (e) {
              setToast(`Could not record history: ${e instanceof Error ? e.message : String(e)}`);
            }
            void refreshGit();
            void changes.reload();
          }}
          onHistory={() => setShowHistory(true)}
        />
        {changes.available ? (
          <Tooltip>
            <TooltipTrigger asChild>
              <button
                type="button"
                className={clsx("btn icon changes-btn", showChanges && "is-active")}
                aria-label={
                  changes.unseenCount > 0 ? `Changes, ${changes.unseenCount} new` : "Changes"
                }
                aria-pressed={showChanges}
                onClick={() => setShowChanges((v) => !v)}
              >
                <ChangesIcon />
                {changes.unseenCount > 0 ? (
                  <span className="changes-badge" aria-hidden="true">
                    {changes.unseenCount > 99 ? "99+" : changes.unseenCount}
                  </span>
                ) : null}
              </button>
            </TooltipTrigger>
            <TooltipContent side="bottom">Changes</TooltipContent>
          </Tooltip>
        ) : null}
        <IconBtn label="Search (⌘P)" onClick={() => setCmd("search")}>
          <SearchIcon />
        </IconBtn>
        <div className="topbar-wide-only">
          <IconBtn
            label={path && bookmarks.includes(path) ? "Remove bookmark" : "Bookmark"}
            onClick={toggleBookmark}
            disabled={!path}
          >
            <StarIcon filled={path ? bookmarks.includes(path) : false} />
          </IconBtn>
        </div>
        <div className="topbar-wide-only">
          <IconBtn label="Daily note" onClick={openDaily}>
            <CalendarIcon />
          </IconBtn>
          <IconBtn label="Tasks" onClick={() => setShowTasks(true)}>
            <CheckSquareIcon />
          </IconBtn>
          <IconBtn label="Graph" onClick={() => setShowGraph(true)}>
            <GraphIcon />
          </IconBtn>
          <span className="topbar-sep" aria-hidden="true" />
          <IconBtn label="Settings" onClick={() => setShowSettings(true)}>
            <SettingsIcon />
          </IconBtn>
        </div>
        <DropdownMenu>
          <Tooltip>
            <TooltipTrigger asChild>
              <DropdownMenuTrigger asChild>
                <button type="button" className="btn icon" aria-label="More">
                  <DotsHorizontalIcon />
                </button>
              </DropdownMenuTrigger>
            </TooltipTrigger>
            <TooltipContent side="bottom">More</TooltipContent>
          </Tooltip>
          <DropdownMenuContent align="end" className="topbar-menu min-w-[220px]">
            <DropdownMenuItem className="narrow-only" disabled={!path} onSelect={toggleBookmark}>
              <StarIcon filled={path ? bookmarks.includes(path) : false} />
              <span>{path && bookmarks.includes(path) ? "Remove bookmark" : "Bookmark"}</span>
            </DropdownMenuItem>
            <DropdownMenuItem className="narrow-only" onSelect={openDaily}>
              <CalendarIcon />
              <span>Daily note</span>
            </DropdownMenuItem>
            <DropdownMenuItem className="narrow-only" onSelect={() => setShowTasks(true)}>
              <CheckSquareIcon />
              <span>Tasks</span>
            </DropdownMenuItem>
            <DropdownMenuItem className="narrow-only" onSelect={() => setShowGraph(true)}>
              <GraphIcon />
              <span>Graph</span>
            </DropdownMenuItem>
            <DropdownMenuItem className="narrow-only" onSelect={() => setShowSettings(true)}>
              <SettingsIcon />
              <span>Settings</span>
            </DropdownMenuItem>
            <DropdownMenuSeparator className="narrow-only" />
            <DropdownMenuItem onSelect={() => setCmd("switcher")}>
              <FileSearchIcon />
              <span>Quick switch</span>
              <DropdownMenuShortcut>⌘O</DropdownMenuShortcut>
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => setShowTrash(true)}>
              <TrashIcon />
              <span>Trash</span>
            </DropdownMenuItem>
            {gitStatus?.enabled ? (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuItem onSelect={() => setShowHistory(true)}>
                  <HistoryIcon />
                  <span>History</span>
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={() => void doCommit()}>
                  <GitCommitIcon />
                  <span>Commit now</span>
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={() => void doCheckpoint()}>
                  <FlagIcon />
                  <span>Checkpoint</span>
                </DropdownMenuItem>
              </>
            ) : null}
            <DropdownMenuSeparator />
            <DropdownMenuItem
              onSelect={(e) => {
                e.preventDefault();
                setTheme(theme === "light" ? "dark" : theme === "dark" ? "system" : "light");
              }}
            >
              {theme === "dark" ? <MoonIcon /> : <SunIcon />}
              <span>Theme</span>
              <DropdownMenuShortcut>{theme}</DropdownMenuShortcut>
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => setShowAbout(true)}>
              <InfoCircledIcon />
              <span>About brain.md</span>
            </DropdownMenuItem>
            <DropdownMenuItem asChild>
              <a href="https://github.com/sponsors/mi4uu" target="_blank" rel="noopener noreferrer">
                <HeartFilledIcon />
                <span>Sponsor on GitHub</span>
              </a>
            </DropdownMenuItem>
            {auth.configured && auth.authenticated && !auth.loading ? (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuItem onSelect={() => void auth.logout()}>
                  <LogOutIcon />
                  <span>Log out ({signedInAs(auth.user)})</span>
                </DropdownMenuItem>
              </>
            ) : null}
          </DropdownMenuContent>
        </DropdownMenu>
      </header>

      <aside className={clsx("sidebar", drawerOpen && "open")}>
        <header>
          <strong className="sidebar-title">Vault</strong>
          <span style={{ flex: 1 }} />
          <IconBtn label="New note" onClick={() => createNote("")}>
            <FilePlusIcon />
          </IconBtn>
          <IconBtn label="New folder" onClick={() => createFolder("")}>
            <FolderPlusIcon />
          </IconBtn>
          <IconBtn label={showHidden ? "Hide hidden notes" : "Show hidden notes"} onClick={toggleShowHidden}>
            <EyeIcon style={showHidden ? undefined : { opacity: 0.45 }} />
          </IconBtn>
        </header>
        <div className="sidebar-scroll">
          <Accordion
            type="multiple"
            value={sidebar.open}
            onValueChange={(v) => sidebar.setOpen(v as SidebarSectionId[])}
            className="sidebar-accordion"
          >
            <AccordionItem value="bookmarks" className="sidebar-item">
              <AccordionTrigger className="sidebar-trigger">
                <span>
                  Bookmarks
                  {bookmarks.length > 0 ? <span className="sidebar-count">{bookmarks.length}</span> : null}
                </span>
              </AccordionTrigger>
              <AccordionContent className="sidebar-body">
                {bookmarks.length === 0 ? (
                  <p className="sidebar-empty">No bookmarks yet</p>
                ) : (
                  bookmarks.map((b) => {
                    const missing = tree.notes.length > 0 && !tree.notes.includes(b);
                    return (
                      <div
                        key={b}
                        className={clsx("tree-row bookmark-row", b === path && "active", missing && "missing")}
                        title={missing ? `${b} no longer exists` : b}
                        onClick={() => {
                          if (!missing) openNote(b);
                        }}
                      >
                        <span className="chev" />
                        <StarIcon filled />
                        <span className="label">{(b.split("/").pop() ?? b).replace(/\.md$/, "")}</span>
                        <button
                          type="button"
                          className="bookmark-remove"
                          aria-label={`Remove bookmark ${b}`}
                          title="Remove bookmark"
                          onClick={(e) => {
                            e.stopPropagation();
                            void updateSettings({ bookmarks: bookmarks.filter((x) => x !== b) });
                          }}
                        >
                          <Cross2Icon />
                        </button>
                      </div>
                    );
                  })
                )}
              </AccordionContent>
            </AccordionItem>

            <AccordionItem value="vault" className="sidebar-item">
              <AccordionTrigger className="sidebar-trigger">Vault</AccordionTrigger>
              <AccordionContent className="sidebar-body">
                <UnseenPathsContext.Provider value={changes.unseenPaths}>
                <FileTree
                  data={tree}
                  activePath={path}
                  folderIcons={folderMeta.icons}
                  basenameCounts={basenameCounts}
                  onOpen={(p) => {
                    void openNote(p);
                    setDrawerOpen(false);
                  }}
                  onCreateNote={createNote}
                  onCreateFolder={createFolder}
                  onRename={renameItem}
                  onDelete={deleteItem}
                  onSetIcon={(p) => setIconPickerPath(p)}
                  onSetMcpPerms={(p) => setPermsPath(p)}
                  showHidden={showHidden}
                  folderSort={folderMeta.sort}
                  dailyDir={dailyDir}
                  homepage={settings.homepage}
                  onSetHomepage={(p) => void updateSettings({ homepage: p })}
                  onSetHidden={setHidden}
                  onSetSort={(folder, sort) =>
                    void metaApi
                      .setSort(folder, sort)
                      .then((r) => setFolderMeta((m) => ({ ...m, sort: r.sort })))
                      .catch((e: unknown) => setToast(`Sort failed: ${e instanceof Error ? e.message : String(e)}`))
                  }
                />
                </UnseenPathsContext.Provider>
              </AccordionContent>
            </AccordionItem>

            <AccordionItem value="tags" className="sidebar-item">
              <AccordionTrigger className="sidebar-trigger">
                <span>
                  Tags
                  {tags.length > 0 ? <span className="sidebar-count">{tags.length}</span> : null}
                </span>
              </AccordionTrigger>
              <AccordionContent className="sidebar-body">
                <TagsContent
                  tags={tags}
                  currentDocTags={currentDocTags}
                  hasOpenNote={path !== null}
                  activeTag={tagFilter}
                />
              </AccordionContent>
            </AccordionItem>

            <AccordionItem value="outline" className="sidebar-item">
              <AccordionTrigger className="sidebar-trigger">Outline</AccordionTrigger>
              <AccordionContent className="sidebar-body">
                {path ? (
                  <Outline content={content} onJump={onOutlineJump} />
                ) : (
                  <p className="sidebar-empty">Open a note to see its outline</p>
                )}
              </AccordionContent>
            </AccordionItem>

            <AccordionItem value="backlinks" className="sidebar-item">
              <AccordionTrigger className="sidebar-trigger">
                <span>
                  Backlinks
                  {backlinks.length > 0 ? <span className="sidebar-count">{backlinks.length}</span> : null}
                </span>
              </AccordionTrigger>
              <AccordionContent className="sidebar-body">
                {path ? (
                  <Backlinks items={backlinks} onOpen={openNote} />
                ) : (
                  <p className="sidebar-empty">Open a note to see backlinks</p>
                )}
              </AccordionContent>
            </AccordionItem>

            <AccordionItem value="graph" className="sidebar-item">
              <AccordionTrigger className="sidebar-trigger">Graph</AccordionTrigger>
              <AccordionContent className="sidebar-body">
                {path ? (
                  <LocalGraph path={path} onOpen={openNote} onExpand={() => setShowGraph(true)} />
                ) : (
                  <p className="sidebar-empty">Open a note to see its graph</p>
                )}
              </AccordionContent>
            </AccordionItem>

            <AccordionItem value="related" className="sidebar-item">
              <AccordionTrigger className="sidebar-trigger">
                <span>
                  Related
                  {relatedState.kind === "ready" && relatedState.hits.length > 0 ? <span className="sidebar-count">{relatedState.hits.length}</span> : null}
                </span>
              </AccordionTrigger>
              <AccordionContent className="sidebar-body">
                {path ? (
                  <Related state={relatedState} onOpen={openNote} />
                ) : (
                  <p className="sidebar-empty">Open a note to see related ones</p>
                )}
              </AccordionContent>
            </AccordionItem>
          </Accordion>
        </div>
      </aside>

      {drawerOpen && isMobile ? <div className="drawer-backdrop open" onClick={() => setDrawerOpen(false)} /> : null}

      {showChanges ? (
        <ChangesView
          changes={changes}
          onOpen={(p) => void openNote(p)}
          beforeRevert={async (p) => {
            // Typing in the open note that has not reached the server yet
            // would otherwise be overwritten by the reverted text.
            if (p === path) await flushSaveRef.current();
          }}
          onVaultChanged={(p) => {
            void refreshTree();
            void refreshGit();
            if (p === path) {
              void api
                .readNote(p)
                .then((data) => {
                  noteRevisionRef.current = data.revision;
                  resetBaselineRef.current(data.content);
                  setContent(data.content);
                })
                .catch((e: unknown) => {
                  const msg = e instanceof Error ? e.message : String(e);
                  if (/^404|not found/i.test(msg)) {
                    setPath(null);
                    setContent("");
                  } else setToast(`Could not reload ${p}: ${msg}`);
                });
            }
          }}
        />
      ) : null}

      <main
        ref={mainRef}
        className={clsx(
          "main",
          showChanges && "is-covered",
          isMobile && mobileView === "preview" && "show-preview",
          !isMobile && desktopView !== "split" && `view-${desktopView}`,
          path && "has-toolbar",
          !path && "is-empty",
        )}
      >
        <div className="pane-head editor-head">
          {layoutSwitch && desktopView !== "preview" ? (
            layoutSwitch
          ) : (
            <>
              <PenIcon />
              <span>Editor</span>
            </>
          )}
        </div>
        <div className="pane-head preview-head">
          {desktopView === "preview" && layoutSwitch ? (
            layoutSwitch
          ) : (
            <>
              <EyeIcon />
              <span>Preview</span>
            </>
          )}
        </div>
        {path ? (
          <div className="toolbar-row">
            <EditorToolbar
              getView={() => editorViewRef.current}
              onUploadClick={() => uploadInputRef.current?.click()}
            />
          </div>
        ) : null}
        <section className="pane editor-pane">
          {tagFilter ? (
            <TagFilterView tag={tagFilter} notes={tagFilteredNotes ?? []} onOpen={openNote} onClear={() => setTagFilter(null)} />
          ) : path ? (
            <>
              {previewShown ? null : propsPanel("editor")}
              <Editor
                value={content}
                onChange={setContent}
                onBlur={() => void flush()}
                basenames={basenames}
                onUploadMedia={uploadMediaForCurrent}
                viewRefOut={editorViewRef}
                onCursorLine={onEditorCursorLine}
                onScrollLine={onEditorScrollLine}
              />
              <input
                ref={uploadInputRef}
                type="file"
                accept="*/*"
                multiple
                hidden
                onChange={onFileInputChange}
              />
            </>
          ) : (
            <div className="empty-state">
              <h2>No note open</h2>
              <p className="hint">
                Pick a note from the sidebar
                <span className="fine-pointer-only">
                  {" "}
                  or press <kbd>⌘O</kbd> to switch
                </span>
              </p>
              <button className="btn primary" onClick={() => createNote("")}>
                <PlusIcon /> New note
              </button>
            </div>
          )}
        </section>
        <section className="pane preview-pane">
          <Preview
            ref={previewHandleRef}
            content={content}
            notePath={path}
            header={previewShown ? propsPanel("preview") : null}
            resolveByBasename={resolveWikilink}
            onOpenNote={openNote}
            onMissingNote={askCreateMissing}
            onOpenTag={(tag) => {
              void (async () => {
                if (!(await leaveNote())) return;
                setTagFilter(tag);
                setPath(null);
                setContent("");
                window.location.hash = `#/tag/${encodeURIComponent(tag)}`;
              })();
            }}
            onScrollLine={onPreviewScrollLine}
            onSelectLine={onPreviewSelectLine}
            baseHost={baseHost}
            onEditTable={path ? onEditTable : undefined}
          />
        </section>
        {path && !isMobile && desktopView === "split" ? (
          <SyncConnector
            mainRef={mainRef}
            editorViewRef={editorViewRef}
            trigger={activeLine}
            hidden={isMobile}
          />
        ) : null}
      </main>

      {isMobile && path && !showChanges ? (
        <nav className="mobile-tabs" aria-label="Editor view">
          <Tabs
            value={mobileView}
            onValueChange={(v) => setMobileView(v as "edit" | "preview")}
            className="w-full"
          >
            <TabsList className="w-full">
              <TabsTrigger value="edit" className="flex-1 gap-1.5">
                <PenIcon /> Edit
              </TabsTrigger>
              <TabsTrigger value="preview" className="flex-1 gap-1.5">
                <EyeIcon /> Preview
              </TabsTrigger>
            </TabsList>
          </Tabs>
        </nav>
      ) : null}

      <CommandBar mode={cmd} onClose={() => setCmd(null)} onOpenNote={openNote} tree={tree} />

      {missingNote ? (
        <CreateNoteDialog path={missingNote} onCreate={createMissing} onClose={() => setMissingNote(null)} />
      ) : null}

      {showSettings ? (
        <Settings
          onClose={() => {
            setShowSettings(false);
            void refreshSettings();
            void refreshTree();
          }}
          theme={theme}
          setTheme={setTheme}
          dailyDir={dailyDir}
          setDailyDir={setDailyDir}
        />
      ) : null}

      {showTasks ? (
        <TasksView
          onClose={() => setShowTasks(false)}
          onOpen={(p) => {
            void openNote(p);
            setShowTasks(false);
          }}
        />
      ) : null}

      {showGraph ? (
        <GraphView currentPath={path} onOpen={openNote} onClose={() => setShowGraph(false)} />
      ) : null}

      {showTrash ? (
        <TrashView
          onClose={() => setShowTrash(false)}
          onRestored={() => void refreshTree()}
        />
      ) : null}

      {showHistory ? (
        <HistoryPanel
          path={path}
          onClose={() => setShowHistory(false)}
          onRestored={async () => {
            if (path) {
              const data = await api.readNote(path);
              noteRevisionRef.current = data.revision;
              resetBaselineRef.current(data.content);
              setContent(data.content);
            }
            void refreshTree();
            void refreshGit();
          }}
        />
      ) : null}

      {iconPickerPath !== null ? (
        <IconPicker
          folderPath={iconPickerPath}
          currentIcon={folderMeta.icons[iconPickerPath] ?? null}
          onClose={() => setIconPickerPath(null)}
          onSave={async (icon) => {
            try {
              const res = await metaApi.set(iconPickerPath, icon);
              setFolderMeta(res.meta);
            } catch (e) {
              setToast(`Icon save failed: ${e instanceof Error ? e.message : String(e)}`);
            }
            setIconPickerPath(null);
          }}
        />
      ) : null}

      {permsPath !== null ? (
        <FolderPermsDialog
          folderPath={permsPath}
          onClose={() => setPermsPath(null)}
        />
      ) : null}

      <AboutDialog open={showAbout} onOpenChange={setShowAbout} />

    </div>
    <Toaster />
    </TooltipProvider>
  );
}

function IconBtn({
  label,
  onClick,
  disabled,
  children,
}: {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  children: React.ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          className="btn icon"
          aria-label={label}
          onClick={onClick}
          disabled={disabled}
        >
          {children}
        </button>
      </TooltipTrigger>
      <TooltipContent side="bottom">{label}</TooltipContent>
    </Tooltip>
  );
}

function TagRow({ tag, count, active }: { tag: string; count: number; active: boolean }) {
  return (
    <li>
      <a
        href={`#/tag/${encodeURIComponent(tag)}`}
        className={clsx("sidebar-tag", active && "active")}
      >
        <span className="sidebar-tag-name">#{tag}</span>
        <span className="sidebar-tag-count">{count}</span>
      </a>
    </li>
  );
}

function TagsContent({
  tags,
  currentDocTags,
  hasOpenNote,
  activeTag,
}: {
  tags: Array<{ tag: string; count: number }>;
  currentDocTags: Set<string>;
  hasOpenNote: boolean;
  activeTag: string | null;
}) {
  if (tags.length === 0 && currentDocTags.size === 0) {
    return <p className="sidebar-empty">No tags in vault</p>;
  }

  // Tags in current doc but not yet indexed (just-typed) — render with count "·".
  const vaultMap = new Map(tags.map((t) => [t.tag.toLowerCase(), t]));

  if (!hasOpenNote) {
    return (
      <ul className="sidebar-tags">
        {tags.map((t) => (
          <TagRow
            key={t.tag}
            tag={t.tag}
            count={t.count}
            active={activeTag === t.tag}
          />
        ))}
      </ul>
    );
  }

  const inDoc: Array<{ tag: string; count: number }> = [];
  for (const t of currentDocTags) {
    const hit = vaultMap.get(t);
    inDoc.push(hit ?? { tag: t, count: 0 });
  }
  inDoc.sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));

  const notInDoc = tags.filter((t) => !currentDocTags.has(t.tag.toLowerCase()));

  return (
    <>
      <div className="sidebar-subhead">
        In this note<span className="sidebar-count">{inDoc.length}</span>
      </div>
      {inDoc.length === 0 ? (
        <p className="sidebar-empty">None</p>
      ) : (
        <ul className="sidebar-tags">
          {inDoc.map((t) => (
            <TagRow
              key={`d:${t.tag}`}
              tag={t.tag}
              count={t.count}
              active={activeTag === t.tag}
            />
          ))}
        </ul>
      )}
      <div className="sidebar-subhead">
        Other tags<span className="sidebar-count">{notInDoc.length}</span>
      </div>
      {notInDoc.length === 0 ? (
        <p className="sidebar-empty">None</p>
      ) : (
        <ul className="sidebar-tags">
          {notInDoc.map((t) => (
            <TagRow
              key={`v:${t.tag}`}
              tag={t.tag}
              count={t.count}
              active={activeTag === t.tag}
            />
          ))}
        </ul>
      )}
    </>
  );
}

// One place for "is my work safe": the open note's save state first, then
// whether the vault's history has caught up. Each state says what it means
// and, where there is something to do, the click does it.
function StatusChip({
  hasNote,
  save,
  git,
  onRetrySave,
  onRecord,
  onHistory,
}: {
  hasNote: boolean;
  save: "saved" | "dirty" | "saving" | "error";
  git: GitStatus | null;
  onRetrySave: () => void;
  onRecord: () => void;
  onHistory: () => void;
}) {
  const history = git?.enabled ? git : null;
  const last = history?.lastCommit
    ? new Date(history.lastCommit.ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
    : null;
  let tone: "ok" | "wait" | "warn" | "error" = "ok";
  let label = "";
  let hint = "";
  let action: (() => void) | null = null;
  if (hasNote && save === "error") {
    tone = "error";
    label = "Not saved";
    hint = "The last save failed. Click to try again.";
    action = onRetrySave;
  } else if (hasNote && save === "saving") {
    tone = "wait";
    label = "Saving";
    hint = "Writing the note to disk.";
  } else if (hasNote && save === "dirty") {
    tone = "warn";
    label = "Unsaved";
    hint = "Changes are saved a moment after you stop typing.";
  } else if (history?.dirty) {
    tone = "warn";
    label = hasNote ? "Saved, not in history" : "Not in history";
    hint = "Saved to disk. Autocommit adds it to history shortly. Click to record it now.";
    action = onRecord;
  } else if (history) {
    label = hasNote ? "Saved" : last ? `In history ${last}` : "No history yet";
    hint = last
      ? `${hasNote ? "Saved to disk and " : ""}in history. Last change ${last}. Click for history.`
      : "Nothing recorded yet.";
    action = onHistory;
  } else if (hasNote) {
    label = "Saved";
    hint = "Saved to disk. Git history is off for this vault.";
  } else {
    return null;
  }
  const body = (
    <>
      <span className="status-dot" aria-hidden="true" />
      <span className="status-label" aria-live="polite">
        {label}
      </span>
    </>
  );
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        {action ? (
          <button type="button" className={`status-chip is-${tone}`} onClick={action} aria-label={`${label}. ${hint}`}>
            {body}
          </button>
        ) : (
          <span className={`status-chip is-${tone}`} tabIndex={0} aria-label={`${label}. ${hint}`}>
            {body}
          </span>
        )}
      </TooltipTrigger>
      <TooltipContent side="bottom" className="max-w-[260px]">
        {hint}
      </TooltipContent>
    </Tooltip>
  );
}

function TagFilterView({
  tag,
  notes,
  onOpen,
  onClear,
}: {
  tag: string;
  notes: string[];
  onOpen: (p: string) => void;
  onClear: () => void;
}) {
  return (
    <div style={{ padding: "var(--space-5)" }}>
      <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 12 }}>
        <TagIcon />
        <strong>#{tag}</strong>
        <span style={{ flex: 1 }} />
        <button className="btn" onClick={onClear}>Clear</button>
      </div>
      {notes.length === 0 ? (
        <p className="muted">No notes with this tag.</p>
      ) : (
        <ul style={{ paddingLeft: 16 }}>
          {notes.map((n) => (
            <li key={n} style={{ margin: "6px 0" }}>
              <a href="#" onClick={(e) => { e.preventDefault(); onOpen(n); }}>
                {n.replace(/\.md$/, "")}
              </a>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
