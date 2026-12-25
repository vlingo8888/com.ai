"use client";

// Client components of the React Server Components router (a "use client" module). The same file is
// served to the browser (`/_nata/rsc/boundaries.js`) and imported by the SSR renderer
// (`.nata/rsc_boundaries.js`), so server-rendered markup hydrates against identical components.
//
// A page is a list of segment nodes, root to leaf: one per route folder (its layout, wrapping its
// template / error / loading / not-found boundaries around an <Outlet>), then the page. <Outlet depth>
// renders the node at that depth from SegmentsContext, which lets the client router keep the nodes of
// layouts it already has (same element, so React keeps their state) and swap only what changed.
//
// Boundaries inside a reused layout must still react to the segment below them changing (show
// loading.tsx right away, reset error.tsx, remount template.tsx): they take the depth of that
// segment and read its current key from KeysContext instead of a key baked into the element.

import { Component, createContext, createElement, Fragment, Suspense, useContext, useEffect } from "react";

export const SegmentsContext = createContext([]);
export const KeysContext = createContext([]);
export const SelectedContext = createContext([]);
export const RouterContext = createContext(null);

const useSegmentKey = (depth) => useContext(KeysContext)[depth] ?? "";

export function Outlet({ depth }) {
  const nodes = useContext(SegmentsContext);
  const selected = useContext(SelectedContext);
  return createElement(SelectedLayoutContext.Provider, { value: selected[depth] ?? [] }, nodes[depth] ?? null);
}

/** The URL segments below the layout being rendered (useSelectedLayoutSegment(s)) */
export const SelectedLayoutContext = createContext([]);

const digestOf = (error) => (error && typeof error === "object" && typeof error.digest === "string" ? error.digest : "");
/** notFound() / forbidden() / unauthorized(): which fallback UI the error asks for, or null */
export const httpFallbackOf = (error) => {
  const digest = digestOf(error);
  if (digest === "NEXT_NOT_FOUND" || digest === "NEXT_HTTP_ERROR_FALLBACK;404") return "notFound";
  if (digest === "NEXT_HTTP_ERROR_FALLBACK;403") return "forbidden";
  if (digest === "NEXT_HTTP_ERROR_FALLBACK;401") return "unauthorized";
  return null;
};
export const isNotFoundError = (error) => httpFallbackOf(error) === "notFound";
export const isRedirectError = (error) => digestOf(error).startsWith("NEXT_REDIRECT");
export const redirectTarget = (error) => {
  const parts = digestOf(error).split(";");
  // NEXT_REDIRECT;<url> (this framework) or NEXT_REDIRECT;<type>;<url>;<status> (Next.js)
  return parts.length >= 4 ? parts[2] : parts.slice(1).join(";");
};

/** error.tsx: renders the segment's error component for errors thrown below it */
export function ErrorBoundary({ depth, ...props }) {
  return createElement(ErrorBoundaryImpl, { ...props, resetKey: useSegmentKey(depth) });
}

class ErrorBoundaryImpl extends Component {
  constructor(props) {
    super(props);
    this.state = { error: null, resetKey: props.resetKey };
    this.reset = () => this.setState({ error: null });
  }
  static getDerivedStateFromError(error) {
    // notFound() / forbidden() / unauthorized() and redirect() are control flow, handled by their own boundaries
    if (httpFallbackOf(error) || isRedirectError(error)) throw error;
    return { error };
  }
  static getDerivedStateFromProps(props, state) {
    // Navigating away resets the boundary, like Next.js
    if (props.resetKey !== state.resetKey) return { error: null, resetKey: props.resetKey };
    return null;
  }
  render() {
    if (this.state.error && this.props.errorComponent) {
      return createElement(this.props.errorComponent, { error: this.state.error, reset: this.reset });
    }
    return this.props.children;
  }
}

/**
 * not-found.tsx / forbidden.tsx / unauthorized.tsx: shown when notFound() / forbidden() /
 * unauthorized() is called below it (an error without a UI here goes to the boundary above)
 */
export function NotFoundBoundary({ depth, ...props }) {
  return createElement(NotFoundBoundaryImpl, { ...props, resetKey: useSegmentKey(depth) });
}

class NotFoundBoundaryImpl extends Component {
  constructor(props) {
    super(props);
    this.state = { fallback: null, resetKey: props.resetKey };
    this.handles = (kind) => !!(kind && props[kind]);
  }
  static getDerivedStateFromError(error) {
    return { fallback: httpFallbackOf(error), error };
  }
  static getDerivedStateFromProps(props, state) {
    if (props.resetKey !== state.resetKey) return { fallback: null, error: null, resetKey: props.resetKey };
    return null;
  }
  render() {
    const { fallback, error } = this.state;
    if (fallback && this.props[fallback]) return this.props[fallback];
    // Not ours (another kind, or a render error): pass it to the boundary above
    if (error) throw error;
    return this.props.children;
  }
}

function Redirect({ to }) {
  const router = useContext(RouterContext);
  useEffect(() => {
    if (router) router.replace(to);
    else window.location.replace(to);
  }, [to]);
  return null;
}

/** redirect() during client navigation or after streaming started */
export class RedirectBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { to: null, resetKey: props.resetKey };
  }
  static getDerivedStateFromError(error) {
    if (isRedirectError(error)) return { to: redirectTarget(error) };
    throw error;
  }
  static getDerivedStateFromProps(props, state) {
    // The page redirected to has arrived. The children say nothing: a reused root layout is the same element
    if (props.resetKey !== state.resetKey) return { to: null, resetKey: props.resetKey };
    return null;
  }
  render() {
    return this.state.to ? createElement(Redirect, { to: this.state.to }) : this.props.children;
  }
}

/** loading.tsx: a Suspense boundary keyed by the child segment, so navigating shows it right away */
export function LoadingBoundary({ depth, fallback, children }) {
  return createElement(Suspense, { key: useSegmentKey(depth), fallback }, children);
}

/** template.tsx: remounted whenever the segment below it changes */
export function TemplateBoundary({ depth, children }) {
  return createElement(Fragment, { key: useSegmentKey(depth) }, children);
}

/** The whole page: providers around the root segment node (identical in SSR and in the browser) */
export function AppRoot({ nodes, keys, selected, router }) {
  // `nodes` is a new array for every page the router shows, even when only the query string changed
  const tree = createElement(SelectedLayoutContext.Provider, { value: (selected && selected[0]) || [] }, createElement(RedirectBoundary, { resetKey: nodes }, nodes[0] ?? null));
  return createElement(
    RouterContext.Provider,
    { value: router },
    createElement(
      KeysContext.Provider,
      { value: keys || [] },
      createElement(SelectedContext.Provider, { value: selected || [] }, createElement(SegmentsContext.Provider, { value: nodes }, tree)),
    ),
  );
}
