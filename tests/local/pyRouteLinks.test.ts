import { describe, it, expect, beforeAll } from "vitest";
import { preloadTreeSitter } from "../../src/local/analyze/treeSitter/engine.js";
import { computePythonRouteLinks } from "../../src/local/analyze/pyRouteLinks.js";

beforeAll(async () => {
  await preloadTreeSitter(["python"]);
});

type Files = Record<string, string>;
const testRole = (rel: string): "test" | "source" => (rel.startsWith("tests/") ? "test" : "source");
function run(files: Files, symbols?: string[]) {
  const all = Object.keys(files);
  const syms = new Set(symbols ?? all.filter((f) => f.startsWith("src/")).flatMap((f) => [...files[f]!.matchAll(/def (\w+)\(/g)].map((m) => `sym:${f}#${m[1]}`)));
  return computePythonRouteLinks({ files: all.map((rel) => ({ rel, role: testRole(rel) })), symbols: syms, read: (rel) => files[rel] ?? null });
}
const pairs = (r: ReturnType<typeof run>) => r.links.map((l) => `${l.testRel} -> ${l.symId}`);

const ROUTES = `from fastapi import APIRouter
router = APIRouter(prefix="/agents")

@router.get("")
async def list_agents():
    return []

@router.get("/{agent_id}")
async def get_agent(agent_id: str):
    return {}

@router.get("/name/{agent_name}")
async def get_agent_by_name(agent_name: str):
    return {}

@router.post("/register")
async def register_agent(body: dict):
    return {}

@router.get("/forward/{name}/{path:path}")
async def forward(name: str, path: str):
    return {}
`;
const APP = `from fastapi import FastAPI
from src.api.routes import agents
from src.api.wrap import Wrapper

fastapi_app = FastAPI()
fastapi_app.include_router(agents.router)
app = Wrapper(fastapi_app)
`;
const WRAP = `class Wrapper:
    def __init__(self, inner):
        self.inner = inner
`;
const CONFTEST = `import pytest
from tests.fixtures.client import *
`;
const CLIENT_FIXTURES = `import pytest
import pytest_asyncio
from httpx import ASGITransport, AsyncClient
from src.api.app import app

@pytest_asyncio.fixture
async def the_app():
    yield app

@pytest_asyncio.fixture
async def client(the_app):
    async with AsyncClient(transport=ASGITransport(app=the_app), base_url="http://t") as c:
        yield c
`;
const BASE: Files = {
  "src/api/__init__.py": "",
  "src/api/routes/__init__.py": "",
  "src/api/routes/agents.py": ROUTES,
  "src/api/app.py": APP,
  "src/api/wrap.py": WRAP,
  "tests/conftest.py": CONFTEST,
  "tests/fixtures/__init__.py": "",
  "tests/fixtures/client.py": CLIENT_FIXTURES
};

describe("SC-02: Python route links", () => {
  it("links a request through a conftest fixture client, a wrapper app and an included router", () => {
    const r = run({
      ...BASE,
      "tests/api/test_agents.py": `class TestAgents:
    async def test_list(self, client):
        r = await client.get("/agents")
        assert r.status_code == 200

    async def test_by_name(self, client):
        r = await client.get(f"/agents/name/{'x'}")
        assert r.status_code == 200

async def test_forward(client):
    r = await client.get("/agents/forward/a/some/deep/path?q=1")
    assert r.status_code == 200
`
    });
    expect(pairs(r)).toEqual([
      "tests/api/test_agents.py -> sym:src/api/routes/agents.py#forward",
      "tests/api/test_agents.py -> sym:src/api/routes/agents.py#get_agent_by_name",
      "tests/api/test_agents.py -> sym:src/api/routes/agents.py#list_agents"
    ]);
    expect(r.counts.routes).toBe(5);
    expect(r.links[0]!.via).toContain("fixture client");
  });

  it("a path value inside an f-string matches a parameter segment only, never a literal one", () => {
    const r = run({
      ...BASE,
      "tests/api/test_one.py": `async def test_get(client):
    aid = "x"
    r = await client.get(f"/agents/{aid}")
    assert r
`
    });
    expect(pairs(r)).toEqual(["tests/api/test_one.py -> sym:src/api/routes/agents.py#get_agent"]);
  });

  it("follows a fixture that hands on another client fixture unchanged", () => {
    const r = run({
      ...BASE,
      "tests/api/test_wrapped.py": `import pytest_asyncio

@pytest_asyncio.fixture
async def api(client, monkeypatch):
    monkeypatch.setenv("K", "v")
    yield client

async def test_register(api):
    r = await api.post("/agents/register", json={})
    assert r
`
    });
    expect(pairs(r)).toEqual(["tests/api/test_wrapped.py -> sym:src/api/routes/agents.py#register_agent"]);
  });

  it("a module-level TestClient over the imported app links; a client over anything else does not", () => {
    const r = run({
      ...BASE,
      "tests/api/test_module_client.py": `from fastapi.testclient import TestClient
from src.api.app import fastapi_app
client = TestClient(fastapi_app)

def test_list():
    assert client.get("/agents").status_code == 200
`,
      "tests/api/test_other_client.py": `from fastapi import FastAPI
from fastapi.testclient import TestClient
other = FastAPI()
client = TestClient(other)

def test_list():
    assert client.get("/agents").status_code == 200
`,
      "tests/api/test_live.py": `import httpx
client = httpx.Client(base_url="http://localhost:8000")

def test_list():
    assert client.get("/agents").status_code == 200
`
    });
    expect(pairs(r)).toEqual(["tests/api/test_module_client.py -> sym:src/api/routes/agents.py#list_agents"]);
  });

  it("a dict's .get or a mock with an app argument is not a client", () => {
    const r = run({
      ...BASE,
      "tests/api/test_not_client.py": `from unittest.mock import MagicMock
from src.api.app import app

def test_dict():
    d = {"/agents": 1}
    assert d.get("/agents") == 1

def test_mock():
    m = MagicMock(app)
    m.get("/agents")
`
    });
    expect(pairs(r)).toEqual([]);
    expect(r.counts.requests).toBe(0);
  });

  it("an app built by a factory inside the fixture is not traced; it is counted", () => {
    const r = run({
      ...BASE,
      "tests/api/test_factory.py": `import pytest
from fastapi.testclient import TestClient
from src.api.app import make_app

@pytest.fixture
def client():
    app = make_app()
    with TestClient(app) as c:
        yield c

def test_list(client):
    assert client.get("/agents").status_code == 200
`
    });
    expect(pairs(r)).toEqual([]);
    expect(r.counts.app_not_traced).toBe(1);
  });

  it("two matching routes: the first registered answers (first-match order); no matching route or a computed path link nothing", () => {
    const routes = ROUTES + `
@router.get("/name/{other}")
async def dup(other: str):
    return {}
`;
    const r = run({
      ...BASE,
      "src/api/routes/agents.py": routes,
      "tests/api/test_unclear.py": `async def test_a(client):
    assert await client.get("/agents/name/x")
    assert await client.get("/nothing/here")
    p = "/agents"
    assert await client.get(p)
    assert await client.get(f"/agents/pre{'x'}")
`
    });
    expect(pairs(r)).toEqual(["tests/api/test_unclear.py -> sym:src/api/routes/agents.py#get_agent_by_name"]);
    expect(r.counts.several_routes).toBe(0);
    expect(r.counts.no_route).toBe(3);
  });

  it("item 66(a): a literal route registered before a parameter route answers its own path, and the other way round", () => {
    const literalFirst = `from fastapi import APIRouter
router = APIRouter(prefix="/messages")

@router.get("/paginated")
async def list_paginated():
    return []

@router.get("/{message_id}")
async def get_message(message_id: str):
    return {}
`;
    const parameterFirst = `from fastapi import APIRouter
router = APIRouter(prefix="/messages")

@router.get("/{message_id}")
async def get_message(message_id: str):
    return {}

@router.get("/paginated")
async def list_paginated():
    return []
`;
    const app = `from fastapi import FastAPI
from src.api.routes import messages

app = FastAPI()
app.include_router(messages.router)
`;
    const client = `import pytest
from fastapi.testclient import TestClient
from src.api.app import app

@pytest.fixture
def client():
    return TestClient(app)
`;
    const files = (routes: string): Files => ({
      "src/api/__init__.py": "",
      "src/api/routes/__init__.py": "",
      "src/api/routes/messages.py": routes,
      "src/api/app.py": app,
      "tests/conftest.py": client,
      "tests/test_messages.py": `def test_page(client):
    assert client.get("/messages/paginated")

def test_one(client):
    assert client.get("/messages/abc")
`
    });
    expect(pairs(run(files(literalFirst)))).toEqual([
      "tests/test_messages.py -> sym:src/api/routes/messages.py#get_message",
      "tests/test_messages.py -> sym:src/api/routes/messages.py#list_paginated"
    ]);
    // Registered first, the parameter route answers "/messages/paginated" too, as the framework would.
    expect(pairs(run(files(parameterFirst)))).toEqual(["tests/test_messages.py -> sym:src/api/routes/messages.py#get_message"]);
  });

  it("item 66(a): where the most specific rule answers (Flask-style converters), two matches stay unresolved", () => {
    const r = run({
      "src/__init__.py": "",
      "src/app.py": `from flask import Flask
app = Flask(__name__)

@app.route("/items/<item_id>", methods=["GET"])
def get_item(item_id):
    return {}

@app.route("/items/<name>", methods=["GET"])
def get_named(name):
    return {}
`,
      "tests/conftest.py": `import pytest
from src.app import app

@pytest.fixture
def client():
    return app.test_client()
`,
      "tests/test_items.py": `def test_item(client):
    assert client.get("/items/abc")
`
    });
    expect(pairs(r)).toEqual([]);
  });

  it("skipped tests, a skipping module, and a test that rebinds the fixture name link nothing", () => {
    const r = run({
      ...BASE,
      "tests/api/test_skip.py": `import pytest

@pytest.mark.skip(reason="later")
async def test_a(client):
    assert await client.get("/agents")

@pytest.mark.skip
class TestB:
    async def test_b(self, client):
        assert await client.get("/agents")

async def test_c(client):
    client = object()
    assert await client.get("/agents")
`,
      "tests/api/test_skip_module.py": `import pytest
pytestmark = pytest.mark.skip("off")

async def test_a(client):
    assert await client.get("/agents")
`
    });
    expect(pairs(r)).toEqual([]);
  });

  it("the nearest fixture wins, and one defined twice at the same level is unclear", () => {
    const r = run({
      ...BASE,
      "tests/api/test_override.py": `import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

@pytest.fixture
def client():
    with TestClient(FastAPI()) as c:
        yield c

def test_list(client):
    assert client.get("/agents").status_code == 200
`,
      "tests/dup/conftest.py": `from tests.fixtures.client import *
from tests.fixtures.other import *
`,
      "tests/fixtures/other.py": `import pytest
from fastapi.testclient import TestClient
from src.api.app import fastapi_app

@pytest.fixture
def client():
    with TestClient(fastapi_app) as c:
        yield c
`,
      "tests/dup/test_dup.py": `def test_list(client):
    assert client.get("/agents").status_code == 200
`
    });
    expect(pairs(r)).toEqual([]);
  });

  it("a handler that is not counted is reported, not linked; routes on an unmounted router are not served", () => {
    const r = run(
      {
        ...BASE,
        "src/api/routes/extra.py": `from fastapi import APIRouter
router = APIRouter(prefix="/extra")

@router.get("")
async def extra():
    return 1
`,
        "tests/api/test_misc.py": `async def test_a(client):
    assert await client.get("/agents")
    assert await client.get("/extra")
`
      },
      ["sym:src/api/routes/extra.py#extra"]
    );
    expect(pairs(r)).toEqual([]);
    expect(r.counts.handler_not_mapped).toBe(1);
    expect(r.counts.no_route).toBe(1);
  });

  it("Flask-style blueprints and route(methods=…) with url_prefix are read by shape", () => {
    const r = run({
      "src/web/__init__.py": "",
      "src/web/views.py": `from flask import Blueprint
bp = Blueprint("items", __name__, url_prefix="/items")

@bp.route("/<int:item_id>", methods=["GET", "DELETE"])
def item(item_id):
    return ""
`,
      "src/web/app.py": `from flask import Flask
from src.web.views import bp
app = Flask(__name__)
app.register_blueprint(bp, url_prefix="/api")
`,
      "tests/test_items.py": `from flask.testing import FlaskClient
from src.web.app import app
client = FlaskClient(app)

def test_delete():
    assert client.delete("/api/3").status_code == 200
`,
      "tests/test_joined.py": `from flask.testing import FlaskClient
from src.web.app import app
client = FlaskClient(app)

def test_joined():
    assert client.get("/api/items/3").status_code == 404
`
    });
    // Flask's url_prefix at registration replaces the blueprint's own prefix; it is not joined.
    expect(pairs(r)).toEqual(["tests/test_items.py -> sym:src/web/views.py#item"]);
  });
});

/** Review findings (12 Dec 2026): each case made a false link in the first version. */
describe("SC-02 review: unclear client, app or route links nothing", () => {
  const MAIN = {
    "src/main.py": `from fastapi import FastAPI
app = FastAPI()

@app.get("/agents/{agent_id}")
def get_agent(agent_id: str):
    return {}

@app.get("/ping")
def ping():
    return 1
`,
    "src/other.py": `from fastapi import FastAPI
other = FastAPI()

@other.get("/agents/{agent_id}")
def other_agent(agent_id: str):
    return {}

@other.get("/ping")
def other_ping():
    return 2
`,
    "tests/conftest.py": `import pytest
from fastapi.testclient import TestClient
from src.main import app as main_app

@pytest.fixture
def app():
    return main_app

@pytest.fixture
def client(app):
    return TestClient(app)
`
  };
  const only = (files: Files) => pairs(run({ ...MAIN, ...files }));

  it("the baseline shape links", () => {
    expect(only({ "tests/test_a.py": `def test_a(client):\n    assert client.get("/ping").status_code == 200\n` })).toEqual(["tests/test_a.py -> sym:src/main.py#ping"]);
  });

  it("F1: a route the reader cannot read, or one added by a call, blocks every request to that app", () => {
    for (const extra of [`@app.get(f"/agents/{ME}x")\ndef get_mex():\n    return 1\n`, `app.add_api_route("/agents/special", special)\n`, `for r in routers:\n    app.include_router(r)\n`]) {
      const files = { ...MAIN, "src/main.py": MAIN["src/main.py"].replace("app = FastAPI()\n", `app = FastAPI()\n${extra}`), "tests/test_a.py": `def test_a(client):\n    assert client.get("/agents/mex").status_code == 200\n` };
      expect(pairs(run(files))).toEqual([]);
    }
  });

  it("F1: an unreadable mount under a readable prefix blocks only requests under that prefix", () => {
    const files = {
      ...MAIN,
      "src/main.py": MAIN["src/main.py"].replace("app = FastAPI()\n", `app = FastAPI()\napp.mount("/static", StaticFiles(directory="s"))\n`),
      "tests/test_a.py": `def test_a(client):\n    assert client.get("/ping").status_code == 200\n\ndef test_b(client):\n    assert client.get("/static/x").status_code == 200\n`
    };
    expect(pairs(run(files))).toEqual(["tests/test_a.py -> sym:src/main.py#ping"]);
  });

  it("F1: an app handed to a function that registers routes: first registered wins, so only later routes are unsure", () => {
    const setup = (body: string, before: boolean) => ({
      ...MAIN,
      "src/setup.py": `def setup(app):\n    ${body}\n`,
      "src/main.py": before
        ? MAIN["src/main.py"].replace("from fastapi import FastAPI\n", "from fastapi import FastAPI\nfrom src.setup import setup\n").replace("app = FastAPI()\n", "app = FastAPI()\nsetup(app)\n")
        : MAIN["src/main.py"].replace("from fastapi import FastAPI\n", "from fastapi import FastAPI\nfrom src.setup import setup\n") + "setup(app)\n",
      "tests/test_a.py": `def test_a(client):\n    assert client.get("/ping").status_code == 200\n`
    });
    const linked = ["tests/test_a.py -> sym:src/main.py#ping"];
    expect(pairs(run(setup(`app.add_api_route("/ping", lambda: 1)`, true)))).toEqual([]);
    expect(pairs(run(setup(`app.add_api_route("/ping", lambda: 1)`, false)))).toEqual(linked);
    expect(pairs(run(setup(`app.router.routes.insert(0, x)`, false)))).toEqual([]);
    expect(pairs(run(setup(`app.add_middleware(X)`, true)))).toEqual(linked);
  });

  it("F2: tests that never send the request link nothing", () => {
    expect(
      only({
        "tests/test_body_skip.py": `import pytest\ndef test_a(client):\n    pytest.skip("later")\n    assert client.get("/ping")\n`,
        "tests/test_module_skip.py": `import pytest\npytest.skip("off", allow_module_level=True)\ndef test_a(client):\n    assert client.get("/ping")\n`,
        "tests/test_class_mark.py": `import pytest\nclass TestA:\n    pytestmark = pytest.mark.skip\n    def test_a(self, client):\n        assert client.get("/ping")\n`,
        "tests/test_list_mark.py": `import pytest\npytestmark = [pytest.mark.skipif(False, reason="x"), pytest.mark.skip("y")]\ndef test_a(client):\n    assert client.get("/ping")\n`,
        "tests/test_alias.py": `import pytest\nskipme = pytest.mark.skip(reason="x")\n@skipme\ndef test_a(client):\n    assert client.get("/ping")\n`,
        "tests/test_xfail.py": `import pytest\n@pytest.mark.xfail(run=False)\ndef test_a(client):\n    assert client.get("/ping")\n`
      })
    ).toEqual([]);
  });

  it("F3: a parametrized fixture name is not the fixture", () => {
    expect(
      only({ "tests/test_a.py": `import pytest\nfrom src.other import other\n@pytest.mark.parametrize("app", [other])\ndef test_a(client):\n    assert client.get("/ping").status_code == 200\n` })
    ).toEqual([]);
  });

  it("F4: a fixture a base test class provides wins over conftest; a base that cannot be read is unclear", () => {
    expect(
      only({
        "tests/base.py": `import pytest\nfrom fastapi.testclient import TestClient\nfrom src.other import other\nclass Base:\n    @pytest.fixture\n    def client(self):\n        return TestClient(other)\n`,
        "tests/test_a.py": `from tests.base import Base\nclass TestA(Base):\n    def test_a(self, client):\n        assert client.get("/ping").status_code == 200\n`,
        "tests/test_b.py": `from elsewhere import Mixin\nclass TestB(Mixin):\n    def test_b(self, client):\n        assert client.get("/ping").status_code == 200\n`
      })
    ).toEqual(["tests/test_a.py -> sym:src/other.py#other_ping"]);
  });

  it("F5: a client rebound by tuple, for or walrus is not the fixture's", () => {
    expect(
      only({
        "tests/test_a.py": `from src.other import other
from fastapi.testclient import TestClient

def test_a(client):
    client, n = TestClient(other), 1
    assert client.get("/ping")

def test_b(client):
    for client in [TestClient(other)]:
        assert client.get("/ping")

def test_c(client):
    if (client := TestClient(other)):
        assert client.get("/ping")
`
      })
    ).toEqual([]);
  });

  it("F6: names rebound later in a module are unclear", () => {
    expect(
      only({
        "tests/fx.py": `import pytest\nfrom fastapi.testclient import TestClient\nfrom src.other import other\n@pytest.fixture\ndef client():\n    return TestClient(other)\n`,
        "tests/test_star.py": `import pytest\nfrom fastapi.testclient import TestClient\nfrom src.main import app\n@pytest.fixture\ndef client():\n    return TestClient(app)\nfrom tests.fx import *\ndef test_a(client):\n    assert client.get("/ping")\n`,
        "tests/test_rebound_app.py": `from fastapi.testclient import TestClient\nfrom src.main import app\nclient = TestClient(app)\nfrom src.other import other as app\ndef test_a():\n    assert client.get("/ping")\n`,
        "tests/test_rebound_client.py": `from fastapi.testclient import TestClient\nfrom src.main import app\nclient = TestClient(app)\nfrom tests.helpers import client\ndef test_a():\n    assert client.get("/ping")\n`
      })
    ).toEqual([]);
  });

  it("F7: a base_url path goes in front of the request path; one that cannot be read links nothing", () => {
    const main = MAIN["src/main.py"] + `
@app.get("/api/ping")
def api_ping():
    return 3
`;
    const r = pairs(run({
      ...MAIN,
      "src/main.py": main,
      "tests/test_a.py": `from fastapi.testclient import TestClient
from src.main import app
c = TestClient(app, base_url="http://t/api")
d = TestClient(app, base_url=URL)

def test_a():
    assert c.get("/ping")

def test_b():
    assert d.get("/ping")
`
    }));
    expect(r).toEqual(["tests/test_a.py -> sym:src/main.py#api_ping"]);
  });

  it("F8: typed converters must fit, and a catch-all followed by more path is not sure", () => {
    const r = run({
      ...MAIN,
      "src/main.py": MAIN["src/main.py"] + `
@app.get("/items/{n:int}")
def item(n: int):
    return n

@app.get("/files/{p:path}/meta")
def meta(p: str):
    return p
`,
      "tests/test_a.py": `def test_a(client):
    assert client.get("/items/abc")
    assert client.get("/files/x")
    assert client.get("/files/x/meta")
    assert client.get("/items/7")
`
    });
    expect(pairs(r)).toEqual(["tests/test_a.py -> sym:src/main.py#item"]);
  });

  it("F9: HEAD links only a route that declares it", () => {
    expect(only({ "tests/test_a.py": `def test_a(client):\n    assert client.head("/ping").status_code == 405\n` })).toEqual([]);
  });

  it("F10: a repository's own *Client class, or another object given app=, is not an HTTP client", () => {
    expect(
      only({
        "tests/helpers.py": `class ApiClient:\n    def __init__(self, app):\n        self.app = app\n    def get(self, name):\n        return name\n`,
        "tests/test_a.py": `from tests.helpers import ApiClient
from src.main import app
settings = Settings(app=app)

def test_a():
    assert ApiClient(app).get("ping")
    c = ApiClient(app)
    assert c.get("/ping")

def test_b():
    assert settings.get("/ping")
`
      })
    ).toEqual([]);
  });

  it("F11: two handlers of one name in a file are not told apart", () => {
    const r = run({
      ...MAIN,
      "src/main.py": MAIN["src/main.py"] + `
@app.get("/dup")
async def same():
    return 1

@app.get("/dup2")
async def same():
    return 2
`,
      "tests/test_a.py": `def test_a(client):\n    assert client.get("/dup2")\n`
    });
    expect(pairs(r)).toEqual([]);
    expect(r.counts.handler_not_mapped).toBe(1);
  });

  it("F13: routes mounted under a module-level if may not exist", () => {
    const r = run({
      ...MAIN,
      "src/admin.py": `from fastapi import APIRouter\nadmin = APIRouter()\n@admin.get("/admin/stats")\ndef stats():\n    return 1\n`,
      "src/main.py": MAIN["src/main.py"].replace("from fastapi import FastAPI\n", "from fastapi import FastAPI\nfrom src.admin import admin\nimport os\n") + `if os.environ.get("ADMIN"):\n    app.include_router(admin)\n`,
      "tests/test_a.py": `def test_a(client):\n    assert client.get("/admin/stats")\n    assert client.get("/ping")\n`
    });
    expect(pairs(r)).toEqual(["tests/test_a.py -> sym:src/main.py#ping"]);
    expect(r.counts.several_routes).toBe(1);
  });

  it("F15: a test class with __init__ is not collected", () => {
    expect(only({ "tests/test_a.py": `class TestA:\n    def __init__(self):\n        pass\n    def test_a(self, client):\n        assert client.get("/ping")\n` })).toEqual([]);
  });

  it("F16: a local app shadows the module-level one; a local import of the app is followed", () => {
    expect(
      only({
        "tests/test_shadow.py": `from fastapi.testclient import TestClient
from src.main import app

def test_a():
    app = create_other()
    client = TestClient(app)
    assert client.get("/ping")

def test_b():
    from src.other import other as app
    client = TestClient(app)
    assert client.get("/ping")
`
      })
    ).toEqual(["tests/test_shadow.py -> sym:src/other.py#other_ping"]);
  });

  it("F17: a parametrized value holding a slash, and %2F, make the path unreadable", () => {
    expect(
      only({
        "tests/test_a.py": `import pytest
@pytest.mark.parametrize("agent", ["a/b"])
def test_a(client, agent):
    assert client.get(f"/agents/{agent}")

def test_b(client):
    assert client.get("/agents/a%2Fb")
`
      })
    ).toEqual([]);
  });

  it("F12: fixture modules that star-import each other are read once each", () => {
    const n = 12;
    const files: Files = { ...MAIN };
    for (let i = 0; i < n; i++)
      files[`tests/fx/m${i}.py`] = `import pytest\n${Array.from({ length: n }, (_, k) => `from tests.fx.m${k} import *`).join("\n")}\n` + (i === 0 ? `from fastapi.testclient import TestClient\nfrom src.main import app\n@pytest.fixture\ndef fxclient():\n    return TestClient(app)\n` : "");
    files["tests/fx/conftest.py"] = "from tests.fx.m11 import *\n";
    files["tests/fx/test_a.py"] = Array.from({ length: 200 }, (_, i) => `def test_${i}(fxclient):\n    assert fxclient.get("/ping")\n`).join("\n");
    const t = Date.now();
    expect(pairs(run(files))).toEqual(["tests/fx/test_a.py -> sym:src/main.py#ping"]);
    expect(Date.now() - t).toBeLessThan(3000);
  });
});

/** Second review (12 Dec 2026): one application, one conftest client, and one thing changed per case. */
describe("SC-02 second review", () => {
  const APP = `from fastapi import FastAPI
app = FastAPI()

@app.get("/agents/{agent_id}")
async def get_agent(agent_id: str):
    return {}
`;
  const OTHER = `from fastapi import FastAPI
other = FastAPI()

@other.get("/agents/{x}")
async def other_agent(x):
    return {}
`;
  const head = `import pytest
from fastapi.testclient import TestClient
from src.main import app
from src.other import other
`;
  const CONF = `${head}
@pytest.fixture
def client():
    with TestClient(app) as c:
        yield c
`;
  const request = `def test_a(client):\n    assert client.get("/agents/special").status_code == 200\n`;
  const base: Files = { "src/main.py": APP, "src/other.py": OTHER, "tests/conftest.py": CONF, "tests/test_a.py": request };
  const handlers = (files: Files) => run({ ...base, ...files }).links.map((l) => l.symId.split("#")[1]);
  /** The same registration placed before the route, where it answers first. */
  const before = (line: string) => APP.replace("app = FastAPI()\n", `app = FastAPI()\n${line}\n`);

  it("the baseline links", () => expect(handlers({})).toEqual(["get_agent"]));

  it.each([
    ["through app.router", before(`app.router.add_api_route("/agents/special", special)`)],
    ["through app.router, after the route", `${APP}app.router.add_api_route("/agents/special", special)\n`],
    ["routes given to the constructor", APP.replace("FastAPI()\n\n", `FastAPI(routes=[Route("/agents/special", special)])\n\n`)],
    ["a route decorator called by hand", before(`app.get("/agents/special")(special)`)],
    ["an include in a comprehension", before(`[app.include_router(r) for r in routers]`)],
    ["a route decorated in a loop", before(`for p in paths:\n    @app.get(p)\n    def special():\n        return 1\n`)],
    ["a route on a class method", before(`class Views:\n    @app.get("/agents/special")\n    def special(self):\n        return 1\n`)],
    ["an include with unpacked options", before(`app.include_router(router, **options)`)],
    ["a mount that captures the path", before(`app.mount("/agents", sub)`)],
    ["a library object that keeps the app and takes routes", before(`api = Api(app)\n@api.route("/agents/special")\ndef special():\n    return 1\n`)],
    ["an application made by a factory", APP.replace("app = FastAPI()", "app = create_app()")],
    ["a module function called with no argument", before(`def register():\n    app.add_api_route("/agents/special", special)\nregister()\n`)]
  ])("an unread route that could answer first links nothing: %s", (_name, main) => expect(handlers({ "src/main.py": main })).toEqual([]));

  it("a router made by a factory is unread, and one registered late is not served", () => {
    expect(handlers({ "src/main.py": before(`from src.r import router\napp.include_router(router)`), "src/r.py": `router = make_router()\n` })).toEqual([]);
    const own = `from fastapi import FastAPI, APIRouter\napp = FastAPI()\nrouter = APIRouter()\napp.include_router(router)\n@router.get("/agents/{agent_id}")\ndef get_agent(agent_id):\n    return 1\n`;
    expect(handlers({ "src/main.py": own })).toEqual([]);
  });

  it("another file that registers on the app blocks it when the app's module loads that file", () => {
    const views = `from src.main import app\n@app.get("/agents/special")\ndef special():\n    return 1\n`;
    expect(handlers({ "src/views.py": views, "src/main.py": before("import src.views") })).toEqual([]);
    // Loaded after the application's module has finished: the earlier route still answers first.
    expect(handlers({ "src/views.py": views })).toEqual(["get_agent"]);
  });

  it("a catch-all that could take an empty rest, or more than one segment, is not sure", () => {
    expect(handlers({ "src/main.py": before(`@app.get("/agents/{p:path}.json")\ndef dump(p):\n    return 1\n`), "tests/test_a.py": request.replace("special", "1.json") })).toEqual([]);
  });

  it.each([
    ["the client rebound after the request", `${head}def test_a(client):\n    client.get("/agents/1")\n    client = TestClient(other)\n`],
    ["a comprehension target named like the client", `${head}def test_a(client):\n    [client.get("/agents/1") for client in clients]\n`],
    ["base_url set on the client", `${head}def test_a(client):\n    client.base_url = "http://t/api"\n    client.get("/agents/1")\n`],
    ["pytest.xfail() in the body", `${head}def test_a(client):\n    pytest.xfail("x")\n    client.get("/agents/1")\n`],
    ["an early return", `def test_a(client):\n    return\n    client.get("/agents/1")\n`],
    ["a request under if False", `def test_a(client):\n    if False:\n        client.get("/agents/1")\n`],
    ["skipif(True)", `${head}@pytest.mark.skipif(True, reason="x")\ndef test_a(client):\n    client.get("/agents/1")\n`],
    ["a test replaced by a later one of its name", `def test_a(client):\n    client.get("/agents/1")\n\ndef test_a(client):\n    client.get("/zzz")\n`],
    ["__test__ = False", `class TestA:\n    __test__ = False\n    def test_a(self, client):\n        client.get("/agents/1")\n`],
    ["a parameter with a default", `${head}def test_a(client=None):\n    client.get("/agents/1")\n`],
    ["a trailing slash the route does not have", `def test_a(client):\n    client.get("/agents/1/")\n`],
    ["a fixture defined only under an if", `${head}if FLAG:\n    @pytest.fixture\n    def client():\n        return TestClient(other)\ndef test_a(client):\n    client.get("/agents/1")\n`],
    ["a module mark that parametrizes the client", `${head}pytestmark = pytest.mark.parametrize("client", [x])\ndef test_a(client):\n    client.get("/agents/1")\n`]
  ])("an unclear client or a request never sent links nothing: %s", (_name, test) => expect(handlers({ "tests/test_a.py": test })).toEqual([]));

  it("fixtures are found as pytest finds them", () => {
    const otherClient = `${head}@pytest.fixture\ndef client():\n    return TestClient(other)\n`;
    // A later star import wins over an earlier named one: unclear.
    expect(handlers({ "tests/f1.py": CONF, "tests/f2.py": otherClient, "tests/conftest.py": "from tests.f1 import client\nfrom tests.f2 import *\n" })).toEqual([]);
    // A plugin named in the test module does not beat conftest.py.
    expect(handlers({ "tests/plug.py": otherClient, "tests/test_a.py": `pytest_plugins = ["tests.plug"]\n${request}` })).toEqual(["get_agent"]);
    // A star import takes only what __all__ names.
    expect(handlers({ "conftest.py": otherClient, "tests/f1.py": `__all__ = ["x"]\n${CONF}`, "tests/conftest.py": "from tests.f1 import *\n" })).toEqual(["other_agent"]);
  });

  it.each<[string, Files]>([
    ["a transport in a local variable", { "tests/conftest.py": `import pytest\nfrom httpx import ASGITransport, AsyncClient\nfrom src.main import app\n@pytest.fixture\nasync def client():\n    transport = ASGITransport(app)\n    async with AsyncClient(transport=transport, base_url="http://t") as c:\n        yield c\n` }],
    ["a base_url constant", { "tests/conftest.py": CONF.replace("TestClient(app)", "TestClient(app, base_url=BASE)").replace("import pytest\n", `import pytest\nBASE = "http://t"\n`) }],
    ["static files mounted last at the root", { "src/main.py": `${APP}app.mount("/", StaticFiles(directory="ui"))\n` }],
    ["a set-up function that reads the environment", { "src/main.py": before(`from src.obs import setup\nsetup(app)`), "src/obs.py": `import os\nfrom otel import Instrumentor\ndef setup(app):\n    if os.environ.get("OTEL"):\n        Instrumentor.instrument_app(app)\n` }],
    ["an unknown hand-over after the routes", { "src/main.py": `${APP}adapter().initialize(app)\n` }],
    ["a query that calls .skip(…)", { "tests/test_a.py": `${request}    assert db.find().skip(10)\n` }],
    ["a skip that depends on the environment", { "tests/conftest.py": CONF.replace("    with Test", `    if not DB:\n        pytest.skip("no database")\n    with Test`) }],
    ["a slash in another parametrized column, or in the query", { "tests/test_a.py": `import pytest\n@pytest.mark.parametrize("agent,url", [("1", "http://x/y")])\ndef test_a(client, agent, url):\n    client.get(f"/agents/{agent}?u={url}")\n` }],
    ["a prefix constant", { "src/main.py": `from fastapi import FastAPI, APIRouter\nPREFIX = "/agents"\napp = FastAPI()\nr = APIRouter(prefix=PREFIX)\n@r.get("/{i}")\nasync def get_agent(i):\n    return {}\napp.include_router(r)\n` }]
  ])("a clear shape links: %s", (_name, files) => expect(handlers(files)).toEqual(["get_agent"]));

  it("a file that cannot be read does not lose the others, unless it could register routes", () => {
    const chain = `x = ${Array.from({ length: 20000 }, () => "1").join(" + ")}\n`;
    expect(handlers({ "src/big.py": chain })).toEqual(["get_agent"]);
    expect(handlers({ "src/broken.py": "def (:\n    app.include_router(x)\n" })).toEqual([]);
  });
});
