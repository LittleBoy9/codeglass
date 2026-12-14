import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { indexFiles } from '../src/host/indexer.ts';
import { expandPhpUse, expandRustUse, langOf, readManifest, scanSource } from '../src/host/langs.ts';

function makeRepo(files: Record<string, string>): string {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'codeglass-langs-')));
  for (const [rel, text] of Object.entries(files)) {
    const p = path.join(root, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, text);
  }
  return root;
}

/** Index a fixture repo and return, per file (relative), the relative targets it imports. */
async function importsOf(files: Record<string, string>): Promise<Record<string, string[]>> {
  const root = makeRepo(files);
  const sources = Object.keys(files).filter((f) => langOf(f)).map((f) => path.join(root, f));
  const packages = new Map<string, string>();
  for (const f of Object.keys(files)) {
    const abs = path.join(root, f);
    for (const [k, d] of readManifest(abs, files[f], path.dirname(abs), path.join)) packages.set(k, d);
  }
  const index = await indexFiles(sources, packages);
  const out: Record<string, string[]> = {};
  for (const [p, info] of index) {
    const rel = (t: string) => path.relative(root, t).split(path.sep).join('/') || '.';
    out[rel(p)] = info.imports.map((i) => rel(i.target)).sort();
  }
  return out;
}

test('Python: relative, absolute, package __init__, multi-line from-imports', async () => {
  const r = await importsOf({
    'app/__init__.py': '',
    'app/main.py': 'from .services import auth, billing\nfrom app.models.user import User\nimport app.db as db\nfrom . import config\nimport os, json\nfrom typing import (\n  List,\n  Dict,\n)\n',
    'app/services/__init__.py': '',
    'app/services/auth.py': 'from ..models import user\nfrom ...outside import nothing\n',
    'app/services/billing.py': '',
    'app/models/__init__.py': '',
    'app/models/user.py': 'class User: pass\n',
    'app/db.py': 'def connect(): pass\n',
    'app/config.py': '',
  });
  assert.deepEqual(r['app/main.py'], ['app/config.py', 'app/db.py', 'app/models/user.py', 'app/services/auth.py', 'app/services/billing.py']);
  assert.deepEqual(r['app/services/auth.py'], ['app/models/user.py']);
});

test('Java and Kotlin: class imports, wildcard packages, static imports', async () => {
  const r = await importsOf({
    'src/main/java/com/acme/App.java': 'package com.acme;\nimport com.acme.service.UserService;\nimport com.acme.model.*;\nimport static com.acme.util.Strings.trim;\nimport java.util.List;\npublic class App {}\n',
    'src/main/java/com/acme/service/UserService.java': 'package com.acme.service;\npublic class UserService {}\n',
    'src/main/java/com/acme/model/User.java': 'package com.acme.model;\npublic record User(String id) {}\n',
    'src/main/java/com/acme/util/Strings.java': 'package com.acme.util;\npublic final class Strings {}\n',
    'src/main/kotlin/com/acme/Api.kt': 'package com.acme\nimport com.acme.service.UserService\nimport com.acme.ext.format as fmt\nclass Api\n',
    'src/main/kotlin/com/acme/ext/Formatting.kt': 'package com.acme.ext\nfun format(s: String) = s\n',
  });
  assert.deepEqual(r['src/main/java/com/acme/App.java'], [
    'src/main/java/com/acme/model',
    'src/main/java/com/acme/service/UserService.java',
    'src/main/java/com/acme/util/Strings.java',
  ]);
  // Kotlin top-level function import falls back to its package folder.
  assert.deepEqual(r['src/main/kotlin/com/acme/Api.kt'], ['src/main/java/com/acme/service/UserService.java', 'src/main/kotlin/com/acme/ext']);
});

test('C#: using a namespace points at the folder that declares it', async () => {
  const r = await importsOf({
    'Shop.Api/Controllers/OrdersController.cs': 'using System;\nusing Shop.Core.Orders;\nusing static Shop.Core.Util.Guard;\nnamespace Shop.Api.Controllers;\npublic class OrdersController {}\n',
    'Shop.Core/Orders/OrderService.cs': 'namespace Shop.Core.Orders\n{\n  public class OrderService {}\n}\n',
    'Shop.Core/Orders/Order.cs': 'namespace Shop.Core.Orders;\npublic record Order(int Id);\n',
    'Shop.Core/Util/Guard.cs': 'namespace Shop.Core.Util;\npublic static class Guard {}\n',
  });
  assert.deepEqual(r['Shop.Api/Controllers/OrdersController.cs'], ['Shop.Core/Orders', 'Shop.Core/Util']);
});

test('Go: module imports resolve to package folders via go.mod', async () => {
  const r = await importsOf({
    'go.mod': 'module github.com/acme/shop\n\ngo 1.22\n',
    'cmd/server/main.go': 'package main\n\nimport (\n\t"fmt"\n\t"github.com/acme/shop/internal/orders"\n\tdb "github.com/acme/shop/internal/storage"\n)\n\nfunc main() {}\n',
    'internal/orders/orders.go': 'package orders\n\nimport "github.com/acme/shop/internal/storage"\n\nfunc Place() {}\n',
    'internal/storage/db.go': 'package storage\n\ntype DB struct{}\n',
  });
  assert.deepEqual(r['cmd/server/main.go'], ['internal/orders', 'internal/storage']);
  assert.deepEqual(r['internal/orders/orders.go'], ['internal/storage']);
});

test('Rust: mod declarations, crate/super/self paths, groups, workspace crates', async () => {
  const r = await importsOf({
    'Cargo.toml': '[package]\nname = "shop-api"\n',
    'src/main.rs': 'mod routes;\nmod db;\nuse crate::routes::orders::create;\nuse shop_core::{models::Order, Config};\nuse std::io;\nfn main() {}\n',
    'src/routes/mod.rs': 'pub mod orders;\n',
    'src/routes/orders.rs': 'use super::super::db::{self, Pool};\nuse self::helpers::*;\nmod helpers;\npub fn create() {}\n',
    'src/routes/orders/helpers.rs': '',
    'src/db.rs': 'pub struct Pool;\n',
    'core/Cargo.toml': '[package]\nname = "shop-core"\n',
    'core/src/lib.rs': 'pub mod models;\npub struct Config;\n',
    'core/src/models.rs': 'pub struct Order;\n',
  });
  assert.deepEqual(r['src/main.rs'], ['core/src/lib.rs', 'core/src/models.rs', 'src/db.rs', 'src/routes/mod.rs', 'src/routes/orders.rs']);
  assert.deepEqual(r['src/routes/mod.rs'], ['src/routes/orders.rs']);
  assert.ok(r['src/routes/orders.rs'].includes('src/routes/orders/helpers.rs'));
});

test('PHP: PSR-4 namespaces from composer.json, grouped use, require', async () => {
  const r = await importsOf({
    'composer.json': JSON.stringify({ autoload: { 'psr-4': { 'App\\': 'app/' } } }),
    'app/Http/Controllers/OrderController.php': "<?php\nnamespace App\\Http\\Controllers;\nuse App\\Models\\{Order, User as Customer};\nuse App\\Services\\Billing;\nuse Illuminate\\Http\\Request;\nrequire_once __DIR__ . '/../helpers.php';\nclass OrderController {\n  use SomeTrait;\n}\n",
    'app/Models/Order.php': '<?php\nnamespace App\\Models;\nclass Order {}\n',
    'app/Models/User.php': '<?php\nnamespace App\\Models;\nclass User {}\n',
    'app/Services/Billing.php': '<?php\nnamespace App\\Services;\nfinal class Billing {}\n',
    'app/Http/helpers.php': '<?php\nfunction money() {}\n',
  });
  assert.deepEqual(r['app/Http/Controllers/OrderController.php'], ['app/Http/helpers.php', 'app/Models/Order.php', 'app/Models/User.php', 'app/Services/Billing.php']);
});

test('Ruby and C/C++: require_relative, lib requires, quoted includes', async () => {
  const r = await importsOf({
    'lib/shop.rb': "require 'json'\nrequire 'shop/cart'\nrequire_relative 'shop/version'\nmodule Shop; end\n",
    'lib/shop/cart.rb': 'class Cart; end\n',
    'lib/shop/version.rb': '',
    'src/main.cpp': '#include <vector>\n#include "net/server.h"\n#include "util.h"\nint main() { return 0; }\n',
    'src/net/server.h': 'class Server {};\n',
    'src/util.h': '',
  });
  assert.deepEqual(r['lib/shop.rb'], ['lib/shop/cart.rb', 'lib/shop/version.rb']);
  assert.deepEqual(r['src/main.cpp'], ['src/net/server.h', 'src/util.h']);
});

test('declared names describe each file', () => {
  assert.deepEqual(scanSource('class User:\n  def _x(self): pass\ndef create_user(): pass\n_private = 1\n', 'py').exports, ['User', 'create_user']);
  assert.deepEqual(scanSource('pub struct Pool;\npub(crate) async fn connect() {}\nfn private() {}\n', 'rust').exports, ['Pool', 'connect']);
  assert.deepEqual(scanSource('package x\nfunc Exported() {}\nfunc (s *S) Method() {}\nfunc private() {}\ntype S struct{}\n', 'go').exports, ['Exported', 'Method', 'S']);
  assert.deepEqual(scanSource('namespace A;\npublic sealed class OrderService {}\ninternal record Order;\n', 'csharp').namespaces, ['A']);
});

test('use-list expansion for Rust and PHP', () => {
  assert.deepEqual(expandRustUse('crate::a::{b,c::{D,E},self}'), ['crate::a::b', 'crate::a::c::D', 'crate::a::c::E', 'crate::a']);
  assert.deepEqual(expandRustUse('crate::db::Database'), ['crate::db::Database']);
  assert.deepEqual(expandPhpUse('App\\Models\\{Order,User}'), ['App\\Models\\Order', 'App\\Models\\User']);
});

test('isBodyless finds interface/abstract/trait methods per language, never for Python', async () => {
  const { isBodyless } = await import('../src/host/langs.ts');
  assert.equal(isBodyless('findByEmail(email: string): Promise<User>;', 'a.ts'), true);
  assert.equal(isBodyless('async findByEmail(email) { return 1 }', 'a.ts'), false);
  assert.equal(isBodyless('User findByEmail(String email);', 'A.java'), true);
  assert.equal(isBodyless('Task<Order> PlaceAsync(Cmd cmd);', 'A.cs'), true);
  assert.equal(isBodyless('public int Count => items.Count;', 'A.cs'), false);
  assert.equal(isBodyless('fn find(&self, id: u64) -> Option<User>;', 'a.rs'), true);
  assert.equal(isBodyless('Find(id int) (*User, error)', 'a.go'), true);
  assert.equal(isBodyless('func (s *Store) Find(id int) (*User, error) {\n}', 'a.go'), false);
  assert.equal(isBodyless('abstract fun find(id: Long): User', 'A.kt'), true);
  assert.equal(isBodyless('fun find(id: Long) = repo.find(id)', 'A.kt'), false);
  assert.equal(isBodyless('def find(self, id):\n    return self.repo.get(id)', 'a.py'), false);
  assert.equal(isBodyless('public function find(int $id): ?User;', 'A.php'), true);
});

test('cleanSymbolName strips signatures from language-server names', async () => {
  const { cleanSymbolName } = await import('../src/host/langs.ts');
  assert.equal(cleanSymbolName('login()'), 'login');
  assert.equal(cleanSymbolName('processCreationForm(Owner, BindingResult, RedirectAttributes) : String'), 'processCreationForm');
  assert.equal(cleanSymbolName('getId() : Integer'), 'getId');
  assert.equal(cleanSymbolName('PlaceAsync<T>(Cmd, CancellationToken)'), 'PlaceAsync');
  assert.equal(cleanSymbolName('(*Server).Start'), '(*Server).Start');
  assert.equal(cleanSymbolName('loginHandler'), 'loginHandler');
  assert.equal(cleanSymbolName('Repo<T>'), 'Repo');
});
