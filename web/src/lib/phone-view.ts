// Phone tabs open read-only unless the desktop layout was editor-only.
export function phoneViewFor(desktop: "split" | "edit" | "preview"): "edit" | "preview" {
  return desktop === "edit" ? "edit" : "preview";
}
