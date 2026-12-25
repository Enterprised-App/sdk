import { useState, type FormEvent } from "react";
import { useQuery } from "enterprised-sdk/react";
import { db, sendCode, signOut, verifyCode } from "./session";
import { ago, useNearEnd } from "./hooks";
import { Avatar, PostCard, PostList, run, Skeleton, Text, uploadImage } from "./ui";

export function SignIn() {
	const [email, setEmail] = useState("");
	const [code, setCode] = useState("");
	const [sent, setSent] = useState(false);
	const [error, setError] = useState("");
	const [busy, setBusy] = useState(false);
	async function submit(e: FormEvent) {
		e.preventDefault();
		setBusy(true); setError("");
		try { if (sent) await verifyCode(email, code.trim()); else { await sendCode(email); setSent(true); } }
		catch (err) { setError((err as Error).message); }
		setBusy(false);
	}
	return (
		<main className="narrow">
			<h1>Sign in</h1>
			<form onSubmit={submit}>
				<label>Email<input type="email" required autoComplete="email" inputMode="email" value={email} onChange={(e) => setEmail(e.target.value)} disabled={sent} /></label>
				{sent && <label>The code we emailed you<input required autoComplete="one-time-code" inputMode="numeric" value={code} onChange={(e) => setCode(e.target.value)} autoFocus /></label>}
				{error && <p className="error" role="alert">{error}</p>}
				<button className="primary" disabled={busy}>{sent ? "Sign in" : "Email me a code"}</button>
				{sent && <button type="button" onClick={() => { setSent(false); setCode(""); }}>Use another email</button>}
			</form>
		</main>
	);
}

export function CreateProfile() {
	const [error, setError] = useState("");
	async function submit(e: FormEvent<HTMLFormElement>) {
		e.preventDefault();
		const f = new FormData(e.currentTarget);
		try { await db.mutation("createProfile", { handle: String(f.get("handle")), name: String(f.get("name")), bio: String(f.get("bio")) }); }
		catch (err) { setError((err as Error).message); }
	}
	return (
		<main className="narrow">
			<h1>Set up your profile</h1>
			<form onSubmit={submit}>
				<label>Name<input name="name" required maxLength={50} autoComplete="name" /></label>
				<label>Handle<input name="handle" required minLength={3} maxLength={20} pattern="[A-Za-z0-9_]+" autoComplete="username" aria-describedby="h" /></label>
				<p id="h" className="muted">3 to 20 letters, numbers or underscores. People can @mention you with it.</p>
				<label>Bio (optional)<textarea name="bio" maxLength={160} rows={2} /></label>
				{error && <p className="error" role="alert">{error}</p>}
				<button className="primary">Continue</button>
			</form>
			<button onClick={signOut}>Sign out</button>
		</main>
	);
}

export function Composer() {
	const [text, setText] = useState("");
	const [file, setFile] = useState<File | null>(null);
	const [busy, setBusy] = useState(false);
	async function submit(e: FormEvent) {
		e.preventDefault();
		setBusy(true);
		const ok = await run((async () => { const image = file ? await uploadImage(file) : undefined; await db.mutation("createPost", { text, image: image as never }); return true; })());
		if (ok) { setText(""); setFile(null); }
		setBusy(false);
	}
	return (
		<form className="card composer" onSubmit={submit}>
			<label className="sr" htmlFor="new-post">What's happening?</label>
			<textarea id="new-post" placeholder="What's happening?" rows={2} maxLength={500} value={text} onChange={(e) => setText(e.target.value)} />
			<div className="row">
				<label className="btn">Photo<input type="file" accept="image/*" hidden onChange={(e) => setFile(e.target.files?.[0] ?? null)} /></label>
				{file && <span className="muted">{file.name}</span>}
				<span className="muted grow" aria-hidden="true">{text.length}/500</span>
				<button className="primary" disabled={busy || (!text.trim() && !file)}>Post</button>
			</div>
		</form>
	);
}

/** Asks the server for 20 more each time the reader reaches the end. The query stays live, so new posts appear on their own. */
export function Feed() {
	const [limit, setLimit] = useState(20);
	const posts = useQuery(db, "feed", { limit });
	const end = useNearEnd(() => posts && posts.length >= limit && setLimit((l) => l + 20));
	return (
		<>
			<Composer />
			<PostList posts={posts} empty={<>Nothing here yet. Write a post, or <a href="#/search">find people to follow</a>.</>} />
			<div ref={end} />
		</>
	);
}

export function Profile({ handle }: { handle: string }) {
	const p = useQuery(db, "profile", { handle });
	const [limit, setLimit] = useState(20);
	const posts = useQuery(db, "userPosts", { handle, limit });
	const end = useNearEnd(() => posts && posts.length >= limit && setLimit((l) => l + 20));
	const [editing, setEditing] = useState(false);
	if (p === undefined) return <Skeleton rows={2} />;
	if (p === null) return <p className="empty">No one has the handle @{handle}.</p>;
	return (
		<>
			<section className="card profile">
				<Avatar url={p.avatarUrl} name={p.name} />
				<h1>{p.name}</h1>
				<p className="muted">@{p.handle}</p>
				{p.bio && <Text text={p.bio} />}
				<p className="muted">{p.posts} posts · {p.followers} followers · {p.following} following</p>
				{p.isMe ? <>
					<button onClick={() => setEditing(!editing)} aria-expanded={editing}>Edit profile</button>
					<button onClick={signOut}>Sign out</button>
					{editing && <EditProfile name={p.name} bio={p.bio} done={() => setEditing(false)} />}
				</> : <button className={p.isFollowing ? "" : "primary"} aria-pressed={p.isFollowing} onClick={() => run(db.mutation(p.isFollowing ? "unfollow" : "follow", { handle: p.handle }))}>{p.isFollowing ? "Following" : "Follow"}</button>}
			</section>
			<PostList posts={posts} empty="No posts yet." />
			<div ref={end} />
		</>
	);
}

function EditProfile({ name, bio, done }: { name: string; bio: string; done: () => void }) {
	async function submit(e: FormEvent<HTMLFormElement>) {
		e.preventDefault();
		const f = new FormData(e.currentTarget);
		const photo = f.get("avatar") as File;
		const ok = await run((async () => {
			const avatar = photo.size ? await uploadImage(photo) : undefined;
			await db.mutation("updateProfile", { name: String(f.get("name")), bio: String(f.get("bio")), avatar: avatar as never });
			return true;
		})());
		if (ok) done();
	}
	return (
		<form onSubmit={submit}>
			<label>Name<input name="name" defaultValue={name} required maxLength={50} /></label>
			<label>Bio<textarea name="bio" defaultValue={bio} maxLength={160} rows={2} /></label>
			<label>Profile photo<input name="avatar" type="file" accept="image/*" /></label>
			<button className="primary">Save</button>
		</form>
	);
}

type Comment = NonNullable<ReturnType<typeof useQuery<typeof import("../../enterprised/functions"), "post">>>["comments"][number];

function Thread({ all, parent, reply }: { all: Comment[]; parent: string | null; reply: (c: Comment) => void }) {
	const kids = all.filter((c) => c.parent === parent);
	if (!kids.length) return null;
	return (
		<ul className="thread">
			{kids.map((c) => (
				<li key={c._id}>
					<p><a href={`#/u/${c.author?.handle}`}><strong>{c.author?.name}</strong></a> <span className="muted">{ago(c._creationTime)}</span></p>
					<Text text={c.text} />
					<button onClick={() => reply(c)}>Reply</button>
					<button onClick={() => confirm("Delete this comment and its replies?") && run(db.mutation("deleteComment", { id: c._id }))}>Delete</button>
					<Thread all={all} parent={c._id} reply={reply} />
				</li>
			))}
		</ul>
	);
}

export function PostPage({ id }: { id: string }) {
	const p = useQuery(db, "post", { id: id as never });
	const [text, setText] = useState("");
	const [to, setTo] = useState<Comment | null>(null);
	if (p === undefined) return <Skeleton />;
	if (p === null) return <p className="empty">This post is gone.</p>;
	return (
		<>
			<PostCard post={p} linkToPost={false} />
			<form className="card" onSubmit={async (e) => { e.preventDefault(); if (await run(db.mutation("addComment", { post: p._id, text, parent: to?._id }).then(() => true))) { setText(""); setTo(null); } }}>
				<label htmlFor="c">{to ? `Replying to ${to.author?.name}` : "Add a comment"}</label>
				<textarea id="c" rows={2} maxLength={300} value={text} onChange={(e) => setText(e.target.value)} required />
				<div className="row"><button className="primary" disabled={!text.trim()}>Comment</button>{to && <button type="button" onClick={() => setTo(null)}>Cancel reply</button>}</div>
			</form>
			<Thread all={p.comments} parent={null} reply={setTo} />
		</>
	);
}

const VERB = { follow: "followed you", like: "liked your post", comment: "commented", mention: "mentioned you" } as const;

export function Notifications() {
	const list = useQuery(db, "notifications", {});
	if (!list) return <Skeleton />;
	return (
		<>
			<div className="row"><h1 className="grow">Notifications</h1><button onClick={() => run(db.mutation("markRead", {}))}>Mark all read</button></div>
			{!list.length && <p className="empty">Nothing yet.</p>}
			<ul className="plain">
				{list.map((n) => (
					<li key={n._id} className={n.read ? "card" : "card unread"}>
						<a href={n.post ? `#/p/${n.post._id}` : `#/u/${n.from?.handle}`} onClick={() => run(db.mutation("markRead", { id: n._id }))}>
							<strong>{n.from?.name ?? "Someone"}</strong> {VERB[n.kind]}{n.post && <span className="muted">: “{n.post.text}”</span>} <span className="muted">{ago(n._creationTime)}</span>
						</a>
					</li>
				))}
			</ul>
		</>
	);
}

export function Saved() {
	return <><h1>Saved</h1><PostList posts={useQuery(db, "savedPosts", {})} empty="Posts you save show up here." /></>;
}

export function Search() {
	const [q, setQ] = useState("");
	const found = useQuery(db, "searchProfiles", { q });
	return (
		<>
			<h1>Find people</h1>
			<label className="sr" htmlFor="q">Search by name</label>
			<input id="q" type="search" placeholder="Search by name" value={q} onChange={(e) => setQ(e.target.value)} />
			<ul className="plain">{found?.map((p) => <li key={p._id} className="card"><a className="who" href={`#/u/${p.handle}`}><Avatar url={p.avatarUrl} name={p.name} /><span><strong>{p.name}</strong> <span className="muted">@{p.handle}</span></span></a></li>)}</ul>
		</>
	);
}
