import { useState, type ReactNode } from "react";
import { useQuery } from "enterprised-sdk/react";
import { db } from "./session";
import { ago } from "./hooks";

/** Errors from buttons show here, announced to screen readers. */
let say: (m: string) => void = () => {};
export const run = async <T,>(p: Promise<T>): Promise<T | undefined> => { try { return await p; } catch (e) { say((e as Error).message); } };
export function Toast() {
	const [msg, set] = useState("");
	say = (m) => { set(m); setTimeout(() => set(""), 5000); };
	return <div className="toast" role="status" aria-live="polite">{msg}</div>;
}

export async function uploadImage(file: File) {
	const url = await db.mutation("uploadUrl");
	return db.upload(url, file);
}

export const Skeleton = ({ rows = 3 }: { rows?: number }) => (
	<div aria-busy="true" aria-label="Loading">{Array.from({ length: rows }, (_, i) => <div key={i} className="skeleton" />)}</div>
);

export function Avatar({ url, name }: { url: string | null; name: string }) {
	return url ? <img className="avatar" src={url} alt="" /> : <span className="avatar" aria-hidden="true">{name.slice(0, 1).toUpperCase()}</span>;
}

/** Turns @handle into a link. */
export const Text = ({ text }: { text: string }) => (
	<p className="text">{text.split(/(@[a-z0-9_]{3,20})/gi).map((part, i) => /^@/.test(part) ? <a key={i} href={`#/u/${part.slice(1).toLowerCase()}`}>{part}</a> : part)}</p>
);

type Card = NonNullable<ReturnType<typeof useQuery<typeof import("../../enterprised/functions"), "feed">>>[number];

export function PostCard({ post, linkToPost = true }: { post: Card; linkToPost?: boolean }) {
	const me = useQuery(db, "me", {});
	const a = post.author;
	return (
		<article className="card">
			{a && <header>
				<a href={`#/u/${a.handle}`} className="who"><Avatar url={a.avatarUrl} name={a.name} /><span><strong>{a.name}</strong> <span className="muted">@{a.handle}</span></span></a>
				<time className="muted" dateTime={new Date(post._creationTime).toISOString()}>{ago(post._creationTime)}</time>
			</header>}
			<Text text={post.text} />
			{post.imageUrl && <img className="photo" src={post.imageUrl} alt="Photo in this post" loading="lazy" />}
			<footer>
				<button aria-pressed={post.likedByMe} onClick={() => run(db.mutation(post.likedByMe ? "unlike" : "like", { post: post._id }))}>
					{post.likedByMe ? "♥" : "♡"} <span className="sr">Like, </span>{post.likeCount}
				</button>
				{linkToPost ? <a className="btn" href={`#/p/${post._id}`}>💬 <span className="sr">Comments, </span>{post.commentCount}</a> : <span>💬 {post.commentCount}</span>}
				<button aria-pressed={post.savedByMe} onClick={() => run(db.mutation("save", { post: post._id, saved: !post.savedByMe }))}>{post.savedByMe ? "Saved" : "Save"}</button>
				{me && a && me._id === a._id && <button onClick={() => confirm("Delete this post?") && run(db.mutation("deletePost", { id: post._id }).then(() => { if (!linkToPost) location.hash = "/"; }))}>Delete</button>}
			</footer>
		</article>
	);
}

export function PostList({ posts, empty }: { posts: Card[] | undefined; empty: ReactNode }) {
	if (!posts) return <Skeleton />;
	if (!posts.length) return <p className="empty">{empty}</p>;
	return <>{posts.map((p) => <PostCard key={p._id} post={p} />)}</>;
}
