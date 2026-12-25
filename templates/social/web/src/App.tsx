import { Component, type ReactNode } from "react";
import { useQuery } from "enterprised-sdk/react";
import { useRoute } from "./hooks";
import { db, useSignedIn } from "./session";
import { CreateProfile, Feed, Notifications, PostPage, Profile, Saved, Search, SignIn } from "./screens";
import { Skeleton, Toast } from "./ui";

class Boundary extends Component<{ children: ReactNode }, { error?: Error }> {
	state: { error?: Error } = {};
	static getDerivedStateFromError(error: Error) { return { error }; }
	render() { return this.state.error ? <p className="error" role="alert">Something went wrong: {this.state.error.message}. <button onClick={() => location.reload()}>Reload</button></p> : this.props.children; }
}

function Shell({ handle }: { handle: string }) {
	const route = useRoute();
	const unread = useQuery(db, "unreadCount", {});
	const [, kind, arg] = route.split("/");
	const here = (r: string) => (route === r ? "page" : undefined);
	return (
		<>
			<nav aria-label="Main">
				<a href="#/" aria-current={here("/")}>Home</a>
				<a href="#/search" aria-current={here("/search")}>Find</a>
				<a href="#/notifications" aria-current={here("/notifications")}>Alerts{!!unread && <span className="badge" aria-label={`${unread} unread`}>{unread}</span>}</a>
				<a href="#/saved" aria-current={here("/saved")}>Saved</a>
				<a href={`#/u/${handle}`} aria-current={route === `/u/${handle}` ? "page" : undefined}>Me</a>
			</nav>
			<main>
				{kind === "u" ? <Profile key={arg} handle={arg} /> : kind === "p" ? <PostPage key={arg} id={arg} /> : kind === "notifications" ? <Notifications />
					: kind === "saved" ? <Saved /> : kind === "search" ? <Search /> : <Feed />}
			</main>
		</>
	);
}

function Signed() {
	const me = useQuery(db, "me", {});
	if (me === undefined) return <main><Skeleton /></main>;
	return me ? <Shell handle={me.handle} /> : <CreateProfile />;
}

export const App = () => <Boundary>{useSignedIn() ? <Signed /> : <SignIn />}<Toast /></Boundary>;
