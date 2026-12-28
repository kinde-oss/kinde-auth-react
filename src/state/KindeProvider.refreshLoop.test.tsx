import "@testing-library/jest-dom/vitest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { MemoryStorage, StorageKeys } from "@kinde/js-utils";
import React, { useEffect, useState } from "react";
import { KindeProvider } from "./KindeProvider";
import { useKindeAuth } from "../hooks/useKindeAuth";

// These tests use the real js-utils, so the storage notifications that drive
// the provider are the ones apps get. Only the token endpoint is faked.
const domain = "https://auth.example.com";
const clientId = "client";
const redirectUri = "http://localhost:3000/callback";

const encode = (value: object) =>
  Buffer.from(JSON.stringify(value)).toString("base64url");

const tokenResponse = (version: number, email = "ada@example.com") => {
  const exp = Math.floor(Date.now() / 1000) + 3600;
  const jwt = (claims: object) =>
    `${encode({ alg: "RS256", typ: "JWT" })}.${encode({ sub: "user_1", exp, ...claims })}.signature`;
  return {
    access_token: jwt({ version }),
    id_token: jwt({
      version,
      email,
      given_name: "Ada",
      family_name: "Lovelace",
    }),
    refresh_token: `refresh.${version}`,
    expires_in: 3600,
  };
};

// An effect that loops stops here, so a failing test cannot disturb the others.
const maxEffectRuns = 20;

const versionOf = (token?: string) =>
  token &&
  JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString()).version;

// Many short waits: React holds updates back until an act() ends, so one long
// wait would hide a loop.
const settle = async () => {
  for (let i = 0; i < 40; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
    });
  }
};

describe("KindeProvider when an effect refreshes the token", () => {
  const fetchMock = vi.fn();
  let store: MemoryStorage;

  const renderApp = (app: React.ReactNode) =>
    render(
      <KindeProvider
        clientId={clientId}
        domain={domain}
        redirectUri={redirectUri}
        store={store}
        forceChildrenRender
      >
        {app}
      </KindeProvider>,
    );

  beforeEach(() => {
    store = new MemoryStorage();
    document.cookie = "_kbrte=1; path=/";
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    fetchMock.mockReset();
    document.cookie = "_kbrte=; path=/; expires=Thu, 01 Jan 1970 00:00:00 GMT";
  });

  const answerWith = (next: () => object) =>
    fetchMock.mockImplementation(async () => Response.json(next()));

  it("stops when the stored tokens do not change", async () => {
    const tokens = tokenResponse(1);
    answerWith(() => tokens);

    const Page = () => {
      const auth = useKindeAuth();
      useEffect(() => {
        if (!auth.isLoading && auth.isAuthenticated) {
          auth.refreshToken({ domain, clientId });
        }
      }, [auth]);
      return <p>{auth.user?.email}</p>;
    };
    renderApp(<Page />);

    expect(await screen.findByText("ada@example.com")).toBeInTheDocument();
    await settle();
    const settled = fetchMock.mock.calls.length;
    // One on load, one from the effect, and at most one more for a context
    // update that was already on its way.
    expect(settled).toBeGreaterThanOrEqual(2);
    expect(settled).toBeLessThanOrEqual(3);
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(settled);
  });

  it.each([
    ["default props", () => ({})],
    ["inline callbacks", () => ({ callbacks: { onError: () => {} } })],
    ["inline popupOptions", () => ({ popupOptions: { width: 600 } })],
  ])(
    "stops when the refresh callback re-renders the provider's parent, with %s",
    async (_name, inlineProps) => {
      const tokens = tokenResponse(1);
      answerWith(() => tokens);

      let effectRuns = 0;
      const Page = ({ onRefresh }: { onRefresh: () => void }) => {
        const auth = useKindeAuth();
        useEffect(() => {
          if (auth.isLoading || !auth.isAuthenticated) return;
          if (++effectRuns > maxEffectRuns) return;
          auth.refreshToken({ domain, clientId, onRefresh });
        }, [auth, onRefresh]);
        return <p>{auth.user?.email}</p>;
      };
      const App = () => {
        const [, setCount] = useState(0);
        const [onRefresh] = useState(() => () => setCount((n) => n + 1));
        return (
          <KindeProvider
            clientId={clientId}
            domain={domain}
            redirectUri={redirectUri}
            store={store}
            forceChildrenRender
            {...inlineProps()}
          >
            <Page onRefresh={onRefresh} />
          </KindeProvider>
        );
      };
      render(<App />);

      expect(await screen.findByText("ada@example.com")).toBeInTheDocument();
      await settle();
      expect(effectRuns).toBeGreaterThanOrEqual(1);
      expect(effectRuns).toBeLessThanOrEqual(2);
    },
  );

  it("keeps the same user when new tokens hold the same profile", async () => {
    let version = 0;
    answerWith(() => tokenResponse(++version));

    let effectRuns = 0;
    const Page = () => {
      const { user, refreshToken } = useKindeAuth();
      useEffect(() => {
        if (!user || ++effectRuns > maxEffectRuns) return;
        refreshToken({ domain, clientId });
      }, [user, refreshToken]);
      return <p>{user?.email}</p>;
    };
    renderApp(<Page />);

    expect(await screen.findByText("ada@example.com")).toBeInTheDocument();
    await settle();
    expect(effectRuns).toBe(1);
  });

  // Apps read claims again when the context changes, so this is intended. It
  // also means that this effect only stops when the tokens stop changing.
  it("runs an effect on the whole context again for each set of new tokens", async () => {
    const lastVersion = 5;
    let version = 0;
    const last = tokenResponse(lastVersion);
    answerWith(() => (++version < lastVersion ? tokenResponse(version) : last));

    let effectRuns = 0;
    const Page = () => {
      const auth = useKindeAuth();
      useEffect(() => {
        if (auth.isLoading || !auth.isAuthenticated) return;
        if (++effectRuns > maxEffectRuns) return;
        auth.refreshToken({ domain, clientId });
      }, [auth]);
      return <p>{auth.user?.email}</p>;
    };
    renderApp(<Page />);

    expect(await screen.findByText("ada@example.com")).toBeInTheDocument();
    await settle();
    expect(effectRuns).toBeGreaterThanOrEqual(lastVersion);
    expect(effectRuns).toBeLessThanOrEqual(lastVersion + 1);
  });

  it("keeps refreshToken stable, even when the refresh returns new tokens", async () => {
    let version = 0;
    answerWith(() => tokenResponse(++version));

    const Page = () => {
      const { isAuthenticated, refreshToken, user } = useKindeAuth();
      useEffect(() => {
        if (isAuthenticated) refreshToken({ domain, clientId });
      }, [isAuthenticated, refreshToken]);
      return <p>{user?.email}</p>;
    };
    renderApp(<Page />);

    expect(await screen.findByText("ada@example.com")).toBeInTheDocument();
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  // Writes one token to the store. A refresh writes several, so another write
  // could update the page and hide that this token is not checked.
  it.each([
    [
      "access",
      "getAccessToken",
      StorageKeys.accessToken,
      tokenResponse(2).access_token,
    ],
    ["ID", "getIdToken", StorageKeys.idToken, tokenResponse(2).id_token],
  ] as const)(
    "tells the app when only the %s token changes",
    async (_name, getToken, key, newToken) => {
      const tokens = tokenResponse(1);
      answerWith(() => tokens);

      const Page = () => {
        // The functions that read tokens change with the tokens, so an effect
        // that depends on the one it calls reads the new value.
        const { [getToken]: readToken } = useKindeAuth();
        const [token, setToken] = useState<string>();
        useEffect(() => {
          readToken().then(setToken);
        }, [readToken]);
        return <p>version {versionOf(token)}</p>;
      };
      renderApp(<Page />);
      expect(await screen.findByText("version 1")).toBeInTheDocument();
      await settle();

      await act(() => store.setSessionItem(key, newToken));
      expect(await screen.findByText("version 2")).toBeInTheDocument();
    },
  );

  it("updates the user when a refresh changes the profile", async () => {
    let tokens = tokenResponse(1);
    answerWith(() => tokens);

    let refresh: () => Promise<unknown> = async () => undefined;
    const Page = () => {
      const auth = useKindeAuth();
      refresh = () => auth.refreshToken({ domain, clientId });
      return <p>{auth.user?.email}</p>;
    };
    renderApp(<Page />);
    expect(await screen.findByText("ada@example.com")).toBeInTheDocument();
    await settle();

    tokens = tokenResponse(2, "countess@example.com");
    await act(async () => {
      await refresh();
    });
    await waitFor(() =>
      expect(screen.getByText("countess@example.com")).toBeInTheDocument(),
    );
  });
});
