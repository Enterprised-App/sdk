import { useEffect, useRef, useState } from "react";

/** The page address after #, like "/u/asha". No router library needed for five screens. */
export function useRoute() {
	const read = () => location.hash.slice(1) || "/";
	const [route, set] = useState(read);
	useEffect(() => { const f = () => set(read()); addEventListener("hashchange", f); return () => removeEventListener("hashchange", f); }, []);
	return route;
}

/** Calls `more` when the sentinel element scrolls into view: load 20 more as the reader reaches the end. */
export function useNearEnd(more: () => void) {
	const ref = useRef<HTMLDivElement>(null);
	const latest = useRef(more);
	latest.current = more;
	useEffect(() => {
		const el = ref.current;
		if (!el) return;
		const io = new IntersectionObserver((e) => e[0].isIntersecting && latest.current(), { rootMargin: "400px" });
		io.observe(el);
		return () => io.disconnect();
	}, []);
	return ref;
}

export const ago = (ms: number) => {
	const s = (Date.now() - ms) / 1000;
	return s < 60 ? "now" : s < 3600 ? `${Math.floor(s / 60)}m` : s < 86400 ? `${Math.floor(s / 3600)}h` : new Date(ms).toLocaleDateString();
};
