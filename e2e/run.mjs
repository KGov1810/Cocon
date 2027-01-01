/**
 * Tests dans un vrai navigateur (Chromium), contre le serveur d'essai :
 *   npm run e2e
 *
 * 1. Parcours complet du tableau de bord (gestes, panneaux, absence, aération,
 *    notifications, programme, marche/arrêt, clavier, déconnexion).
 * 2. Atlantic qui ne confirme pas : l'écran garde son état jusqu'à la lecture suivante.
 * 3. Mise en page : petit écran, grand écran, animations réduites.
 * 4. Accessibilité (axe-core) sur chaque écran, en clair et en sombre.
 *
 * Le script s'arrête au premier échec et l'explique ; il renvoie un code
 * d'erreur pour pouvoir servir dans une vérification automatique.
 */

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { chromium } from "playwright";

import { fakePhone } from "../test/fixtures/phone.js";
import { ACCESS_KEY, startServer } from "./server.mjs";

const AXE = await readFile(createRequire(import.meta.url).resolve("axe-core/axe.min.js"), "utf8");
const CONFIRMED = { timeout: 15_000 };

let passed = 0;
async function step(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    console.log(`  ✗ ${name}`);
    throw err;
  }
}

/** Nouvelle page qui note toute erreur JavaScript ou console. */
async function openPage(browser, options = {}) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: "fr-FR", ...options });
  const page = await context.newPage();
  page.errors = [];
  page.on("pageerror", (err) => page.errors.push(err.message));
  page.on("console", (msg) => msg.type() === "error" && !msg.text().includes("401") && page.errors.push(msg.text()));
  return page;
}

async function signIn(page, url) {
  await page.goto(url);
  await page.fill("#access-key", ACCESS_KEY);
  await page.click("button[type=submit]");
  await page.waitForSelector("#dial:not([hidden])");
  await page.waitForTimeout(500);
}

/** Glisse le doigt (souris) de (x0, y0) à (x1, y1), relatif au chiffre. */
async function drag(page, x0, y0, x1, y1, steps = 12) {
  const box = await page.locator("#dial").boundingBox();
  await page.mouse.move(box.x + x0, box.y + y0);
  await page.mouse.down();
  for (let i = 1; i <= steps; i += 1) {
    await page.mouse.move(box.x + x0 + ((x1 - x0) * i) / steps, box.y + y0 + ((y1 - y0) * i) / steps);
    await page.waitForTimeout(16);
  }
}

const shown = async (page) => (await page.textContent("#dial-whole")) + (await page.textContent("#dial-decimal"));
const text = (page, selector) => page.locator(selector).first().innerText();
const activeRoom = (page) => page.getAttribute("#tabs .tab[aria-pressed=true]", "aria-label");
const waitConfirmed = (page, selector = "#send-line") =>
  page.locator(selector).filter({ hasText: "Confirmé" }).waitFor(CONFIRMED);

async function openTile(page, index) {
  await page.locator("#tiles .tile").nth(index).click();
  await page.waitForSelector("dialog#sheet[open]");
  await page.waitForTimeout(400);
}

/* ---------- 1. Parcours complet ---------- */

async function journey(browser, url) {
  console.log("Parcours complet");
  const page = await openPage(browser);
  await signIn(page, url);

  await step("connexion et pièce affichée", async () => {
    assert.equal(await page.locator("#tabs .tab").count(), 2);
    assert.notEqual(await page.getAttribute("#app", "data-mode"), "off");
  });

  await step("barre d'état de la couleur du mode", async () => {
    const colors = await page.evaluate(() => {
      const scene = getComputedStyle(document.getElementById("app")).getPropertyValue("--scene-bg").trim();
      return { scene, metas: [...document.querySelectorAll('meta[name="theme-color"]')].map((m) => m.content) };
    });
    assert.deepEqual(colors.metas, [colors.scene, colors.scene]);
  });

  await step("glisser vers le haut envoie la consigne", async () => {
    const before = await shown(page);
    await drag(page, 195, 260, 195, 214);
    assert.match(await text(page, "#dial-hint"), /relâchez pour envoyer/);
    await page.mouse.up();
    assert.notEqual(await shown(page), before);
    await waitConfirmed(page);
  });

  await step("élastique au-delà du maximum", async () => {
    await drag(page, 195, 300, 195, -400, 24);
    assert.match(await text(page, "#dial-hint"), /^Maximum/);
    await page.mouse.up();
    await waitConfirmed(page);
  });

  await step("glisser de côté change de pièce", async () => {
    const before = await activeRoom(page);
    await drag(page, 300, 200, 150, 205, 6);
    await page.mouse.up();
    await page.waitForTimeout(500);
    assert.notEqual(await activeRoom(page), before);
  });

  await step("panneau Mode : alerte chaud contre froid", async () => {
    await openTile(page, 0);
    assert.match(await text(page, "#sheet-title"), /^Mode/);
    await page.locator("#sheet .chip", { hasText: "Froid" }).click();
    await page.waitForTimeout(300);
    assert.ok(await page.isVisible("dialog#sheet[open]"), "le panneau doit rester ouvert");
    assert.equal(await page.locator("#sheet .warning").count(), 1);
    await page.locator("#sheet button", { hasText: "Fermer" }).click();
  });

  await step("panneau Volets : un choix envoie, ferme, et la tuile change à la confirmation", async () => {
    await openTile(page, 2);
    const before = await page.locator("#tiles .tile").nth(2).innerText();
    await page.locator("#sheet .chip", { hasText: "Position 2" }).click();
    await page.waitForTimeout(300);
    assert.ok(!(await page.isVisible("dialog#sheet[open]")));
    assert.equal(await page.locator("#tiles .tile").nth(2).innerText(), before, "pas avant la réponse d'Atlantic");
    assert.equal(await text(page, "#status-line"), "Volets en position 2 demandés");
    await waitConfirmed(page);
    assert.match(await page.locator("#tiles .tile").nth(2).innerText(), /Pos\. 2/);
  });

  await step("panneau Options : un appui ne ferme pas, un grand tirage ferme", async () => {
    await openTile(page, 3);
    await page.click("#sheet-title");
    await page.waitForTimeout(200);
    assert.ok(await page.isVisible("dialog#sheet[open]"), "appui sur le titre");
    const grab = await page.locator("#sheet .sheet__grab").boundingBox();
    const x = grab.x + grab.width / 2;
    await page.mouse.move(x, grab.y + 10);
    await page.mouse.down();
    for (let i = 1; i <= 5; i += 1) {
      await page.mouse.move(x, grab.y + 10 + 8 * i);
      await page.waitForTimeout(60);
    }
    await page.mouse.up();
    await page.waitForTimeout(350);
    assert.ok(await page.isVisible("dialog#sheet[open]"), "petit tirage lent");
    await page.mouse.move(x, grab.y + 10);
    await page.mouse.down();
    for (let i = 1; i <= 7; i += 1) {
      await page.mouse.move(x, grab.y + 10 + 30 * i);
      await page.waitForTimeout(16);
    }
    await page.mouse.up();
    await page.waitForTimeout(300);
    assert.ok(!(await page.isVisible("dialog#sheet[open]")), "grand tirage");
  });

  await step("programme : éditeur et retour", async () => {
    await page.click("#ribbon");
    await page.waitForSelector("dialog#sheet[open]");
    await page.locator("#sheet button", { hasText: "Modifier le programme" }).click();
    const back = page.locator("#sheet .sheet__head .icon-button");
    assert.equal(await back.getAttribute("aria-label"), "Retour au programme");
    await back.click();
    assert.match(await text(page, "#sheet-title"), /^Programme/);
    await page.locator("#sheet button", { hasText: "Fermer" }).click();
  });

  await step("absence : programmer puis annuler", async () => {
    await page.click("#open-absence-top");
    await page.waitForSelector("dialog#absence[open]");
    assert.ok(await page.locator("#absence .sheet__status").isHidden(), "ligne d'état vide masquée");
    await page.locator("#absence button", { hasText: "Programmer l'absence" }).click();
    await waitConfirmed(page, "#absence .sheet__status");
    await page.locator("#absence button", { hasText: "Fermer" }).click();
    await page.locator("#ribbon-text", { hasText: "Absence en cours" }).waitFor(CONFIRMED);
    assert.equal(await page.getAttribute("#app", "data-mode"), "off");
    assert.equal(await text(page, "#status-line"), "Arrêtée pendant l'absence");
    await page.click("#ribbon");
    await page.waitForSelector("dialog#absence[open]");
    await page.locator("#absence button", { hasText: "Annuler l'absence" }).click();
    await waitConfirmed(page, "#absence .sheet__status");
    await page.locator("#absence button", { hasText: "Fermer" }).click();
    await page.locator("#ribbon-text", { hasNotText: "Absence" }).waitFor(CONFIRMED);
  });

  await step("rallumer : l'écran attend la réponse d'Atlantic avant de prendre la couleur", async () => {
    assert.equal(await page.getAttribute("#app", "data-mode"), "off");
    await page.click("#power");
    await page.waitForTimeout(200);
    assert.equal(await page.getAttribute("#app", "data-mode"), "off", "pas de couleur avant la réponse");
    assert.equal(await text(page, "#dial-state"), "ENVOI À ATLANTIC…");
    assert.match(await text(page, "#status-line"), /^Allumage en .+ demandé$/);
    assert.equal(await text(page, "#send-line"), "En attente de la réponse d'Atlantic…");
    assert.equal(await page.getAttribute("#power", "aria-busy"), "true");
    await waitConfirmed(page);
    assert.notEqual(await page.getAttribute("#app", "data-mode"), "off");
    assert.equal(await page.getAttribute("#power", "aria-busy"), "false");
    assert.doesNotMatch(await text(page, "#dial-state"), /ENVOI/);
  });

  await step("clavier : le curseur règle et envoie la consigne", async () => {
    await page.waitForTimeout(500);
    await page.focus("#setpoint");
    const before = Number(await page.inputValue("#setpoint"));
    await page.keyboard.press("ArrowUp");
    await page.keyboard.press("ArrowUp");
    assert.equal(Number(await page.inputValue("#setpoint")), before + 1);
    assert.match(await text(page, "#send-line"), /Envoi dans un instant/);
    await waitConfirmed(page);
  });

  await step("clavier pendant un envoi : message et consigne inchangée", async () => {
    await page.waitForTimeout(500);
    const before = await page.inputValue("#setpoint");
    assert.match(await text(page, "#dial-hint"), /↕/, "réglable avant l'envoi");
    await openTile(page, 1);
    await page.locator("#sheet .chip[aria-pressed=false]").first().click();
    await page.waitForTimeout(300);
    assert.doesNotMatch(await text(page, "#dial-hint"), /↕/, "pas proposé pendant l'envoi");
    await page.focus("#setpoint");
    await page.keyboard.press("ArrowUp");
    assert.match(await text(page, "#send-line"), /déjà en cours/);
    assert.equal(await page.inputValue("#setpoint"), before);
    assert.equal((await shown(page)).replace(",", "."), String(Number(before)));
    await page.waitForTimeout(2500);
  });

  await step("clavier puis autre commande : la consigne part juste après", async () => {
    await page.focus("#setpoint");
    await page.keyboard.press("ArrowUp");
    const wanted = Number(await page.inputValue("#setpoint"));
    // Dans la pause d'1,2 s avant l'envoi de la consigne, on change la vitesse.
    await openTile(page, 1);
    await page.locator("#sheet .chip[aria-pressed=false]").first().click();
    await page.locator("#status-line", { hasText: /^Consigne à .+ demandée$/ }).waitFor(CONFIRMED);
    await waitConfirmed(page);
    // Chez Atlantic (faux cloud : la valeur apparaît 3 s après l'envoi).
    const name = await text(page, "#tabs .tab[aria-pressed=true] .tab__name");
    let real = null;
    for (let i = 0; i < 12 && real !== wanted; i += 1) {
      await page.waitForTimeout(500);
      real = await page.evaluate(
        async (n) => (await (await fetch("/api/state")).json()).rooms.find((r) => r.name === n).setpoint,
        name,
      );
    }
    assert.equal(real, wanted);
  });

  await step("menu « … » : notifications, actualiser, diagnostic, déconnexion", async () => {
    await page.click("#open-more");
    await page.waitForSelector("dialog#more[open]");
    const items = (await page.locator("#more .sheet__body > *").allInnerTexts()).map((t) => t.trim().split("\n")[0]);
    assert.deepEqual(items, ["Connecté en tant que Essai.", "Me prévenir avant le rallumage", "Actualiser maintenant", "Ouvrir le diagnostic", "Se déconnecter"]);
  });

  await step("déconnexion : écran de connexion et barre d'état d'origine", async () => {
    await page.click("#signout");
    await page.waitForSelector("#access-key");
    assert.ok(await page.isHidden("#app"));
    const metas = await page.evaluate(() => [...document.querySelectorAll('meta[name="theme-color"]')].map((m) => m.content));
    assert.deepEqual(metas, ["#e8ecea", "#0d141a"]);
  });

  await step("aucune erreur dans la console", async () => assert.deepEqual(page.errors, []));
  await page.context().close();
}

async function programPanel(browser) {
  console.log("Programme");
  const server = await startServer();
  const page = await openPage(browser);
  const status = "#sheet .sheet__status";
  const follow = page.locator("#sheet [role=switch]");
  const powerOn = page.locator("#sheet button", { hasText: /^Allumer en/ });
  const openRibbon = async () => {
    await page.click("#ribbon");
    await page.waitForSelector("dialog#sheet[open]");
  };
  const closeSheet = () => page.locator("#sheet button", { hasText: "Fermer" }).click();
  const rememberSalonMode = (mode) => page.evaluate((m) => localStorage.setItem("cocon.lastMode.1003", m), mode);
  try {
    await signIn(page, server.url);

    await step("suivre le programme : l'interrupteur et le bandeau changent avec la confirmation", async () => {
      await openRibbon();
      await follow.click();
      await waitConfirmed(page, status);
      assert.equal(await follow.getAttribute("aria-checked"), "true");
      assert.match(await page.textContent("#ribbon-text"), /^Programme : /);
      assert.equal(await powerOn.count(), 0, "pièce déjà allumée");
      await page.waitForTimeout(2500);
      assert.equal(await follow.getAttribute("aria-checked"), "true", "une lecture en retard ne revient pas en arrière");
    });

    await step("enregistrer un créneau : l'éditeur montre aussitôt les nouveaux créneaux", async () => {
      await page.locator("#sheet button", { hasText: "Modifier le programme" }).click();
      const before = await page.locator("#sheet .slot").count();
      await page.locator("#sheet button", { hasText: "Ajouter un changement" }).click();
      await page.locator("#sheet button", { hasText: "Enregistrer" }).click();
      await waitConfirmed(page, status);
      await page.locator("#sheet .sheet__head .icon-button").click();
      await page.locator("#sheet button", { hasText: "Modifier le programme" }).click();
      assert.equal(await page.locator("#sheet .slot").count(), before + 1);
      await page.locator("#sheet .sheet__head .icon-button").click();
      await closeSheet();
    });

    await step("programme suivi, pièce à l'arrêt : le panneau prévient et permet d'allumer", async () => {
      await page.locator("#tabs .tab").nth(1).click();
      await page.waitForTimeout(400);
      assert.equal(await page.getAttribute("#app", "data-mode"), "off");
      await rememberSalonMode("heat");
      await openRibbon();
      assert.equal(await page.locator("#sheet .warning").count(), 0, "programme pas encore suivi");
      await follow.click();
      await waitConfirmed(page, status);
      assert.match(await text(page, "#sheet .warning"), /^La pièce est à l'arrêt/);
      assert.equal(await page.textContent("#ribbon-text"), "Programme actif, pièce à l'arrêt");
      assert.equal(await powerOn.innerText(), "Allumer en chauffage");
      await powerOn.click();
      await page.locator(status, { hasText: "Allumage en chauffage demandé" }).waitFor(CONFIRMED);
      await waitConfirmed(page, status);
      assert.equal(await page.getAttribute("#app", "data-mode"), "heat");
      assert.equal(await page.locator("#sheet .warning").count(), 0);
      assert.equal(await powerOn.count(), 0);
      await closeSheet();
    });

    await step("allumer depuis le programme : l'alerte chaud contre froid reste en place", async () => {
      await page.click("#power");
      await waitConfirmed(page);
      await rememberSalonMode("cool");
      await openRibbon();
      assert.equal(await powerOn.innerText(), "Allumer en froid");
      await powerOn.click();
      assert.match(await text(page, "#sheet-title"), /^Mode/);
      assert.match(await text(page, "#sheet .warning"), /Touchez à nouveau « Froid »/);
      assert.equal(await page.getAttribute("#app", "data-mode"), "off");
      await closeSheet();
    });

    await step("aucune erreur dans la console", async () => assert.deepEqual(page.errors, []));
  } finally {
    await page.context().close();
    await server.close();
  }
}

async function ecoHours(browser) {
  console.log("Heures Éco du programme");
  const server = await startServer({ economyMs: 800 });
  const page = await openPage(browser);
  const economy = page.locator("#sheet [role=switch]").nth(1);
  const eco = page.locator("#sheet .slot .chip", { hasText: "Éco" });
  const openEditor = async () => {
    await page.click("#ribbon");
    await page.waitForSelector("dialog#sheet[open]");
    await page.locator("#sheet button", { hasText: "Modifier le programme" }).click();
  };
  const closeSheet = () => page.locator("#sheet button", { hasText: "Fermer" }).click();
  try {
    await signIn(page, server.url);

    await step("économie coupée à la main, programme suivi", async () => {
      await openTile(page, 3);
      await economy.click();
      await waitConfirmed(page, "#sheet .sheet__status");
      assert.equal(await economy.getAttribute("aria-checked"), "false");
      await closeSheet();
      await page.click("#ribbon");
      await page.locator("#sheet [role=switch]").click();
      await waitConfirmed(page, "#sheet .sheet__status");
      await closeSheet();
    });

    await step("allumer Éco sur chaque heure et enregistrer toute la semaine", async () => {
      await openEditor();
      assert.equal(await eco.count(), 2);
      for (const i of [0, 1]) {
        assert.equal(await eco.nth(i).getAttribute("aria-pressed"), "false");
        await eco.nth(i).click();
        assert.equal(await eco.nth(i).getAttribute("aria-pressed"), "true");
      }
      await page.locator("#sheet .chip", { hasText: "Toute la semaine" }).click();
      await page.locator("#sheet button", { hasText: "Enregistrer" }).click();
      await waitConfirmed(page, "#sheet .sheet__status");
      await page.locator("#sheet .sheet__head .icon-button").click();
      assert.match(await text(page, "#sheet"), /06:00 20° éco, 22:00 19° éco/);
      await closeSheet();
    });

    await step("l'appli rouverte garde les heures Éco", async () => {
      await page.reload();
      await page.waitForSelector("#tabs .tab");
      await openEditor();
      assert.equal(await page.locator("#sheet .slot .chip[aria-pressed=true]").count(), 2);
      await page.locator("#sheet .sheet__head .icon-button").click();
      await closeSheet();
    });

    await step("le serveur active l'économie tout seul, et les Options le disent", async () => {
      await openTile(page, 3);
      await page.locator('#sheet [role=switch][aria-checked="true"]').waitFor({ timeout: 30_000 });
      assert.equal(await economy.getAttribute("aria-checked"), "true");
      assert.match(await text(page, "#sheet"), /selon ses heures Éco/);
      await closeSheet();
    });

    await step("une heure passée en Arrêt n'a plus de bouton Éco", async () => {
      await openEditor();
      await page.locator("#sheet .slot .chip", { hasText: "Arrêt" }).first().click();
      assert.equal(await eco.count(), 1);
    });

    await step("aucune erreur dans la console", async () => assert.deepEqual(page.errors, []));
  } finally {
    await page.context().close();
    await server.close();
  }
}

async function airing(browser) {
  console.log("Aération");
  const server = await startServer({ airingMs: 7_000 });
  const page = await openPage(browser);
  const other = await openPage(browser);
  const ribbon = (target, hasText) => target.locator("#ribbon-text", { hasText }).waitFor(CONFIRMED);
  const mode = (target, wanted) =>
    target.waitForFunction((m) => document.getElementById("app").dataset.mode === m, wanted, CONFIRMED);
  const openAiring = async () => {
    await page.click("#open-airing");
    await page.waitForSelector("dialog#airing[open]");
  };
  const button = (name) => page.locator("#airing button", { hasText: name });
  const reload = async (target) => {
    await target.click("#open-more");
    await target.click("#refresh");
    await target.keyboard.press("Escape");
  };
  try {
    await signIn(page, server.url);
    await signIn(other, server.url);

    await step("panneau Aérer : ce qui va s'arrêter et se rallumer", async () => {
      await openAiring();
      assert.deepEqual(await page.locator("#airing li").allInnerTexts(), [
        "Chambre : se rallumera en chauffage",
        "Salon : restera à l'arrêt",
      ]);
      assert.deepEqual(await page.locator("#airing .chips button").allInnerTexts(), ["5 min", "10 min", "15 min", "20 min"]);
    });

    await step("aérer 10 min : l'écran attend Atlantic, puis passe en pause", async () => {
      await button("10 min").click();
      assert.ok(!(await page.isVisible("dialog#airing[open]")));
      assert.equal(await text(page, "#status-line"), "Aération de 10 min demandée");
      assert.equal(await page.getAttribute("#app", "data-mode"), "heat", "pas avant la réponse d'Atlantic");
      await waitConfirmed(page);
      assert.equal(await page.getAttribute("#app", "data-mode"), "off");
      assert.match(await page.textContent("#ribbon-text"), /^Aération jusqu'à \d\d:\d\d$/);
      assert.equal(await text(page, "#status-line"), "En pause · se rallumera en chauffage");
      assert.ok(await page.isHidden("#open-airing"), "le bandeau suffit pendant l'aération");
    });

    await step("l'autre téléphone voit l'aération", async () => {
      await page.waitForTimeout(3500);
      await reload(page);
      await reload(other);
      await ribbon(other, /^Aération jusqu'à/);
      await mode(other, "off");
    });

    await step("à l'heure dite, la pièce se rallume sans aucune action", async () => {
      await page.waitForTimeout(17_000);
      await reload(page);
      await mode(page, "heat");
      await ribbon(page, /^Programme/);
      assert.equal(await page.locator("#tabs .tab").nth(1).getAttribute("aria-label"), "Salon, —, Arrêt");
    });

    await step("rallumer maintenant : la pièce repart et le bandeau disparaît", async () => {
      await openAiring();
      await button("20 min").click();
      await waitConfirmed(page);
      await ribbon(page, /^Aération jusqu'à/);
      await page.waitForTimeout(3500);
      await reload(page);
      await page.click("#ribbon");
      await page.waitForSelector("dialog#airing[open]");
      await button("Rallumer maintenant").click();
      await waitConfirmed(page);
      assert.equal(await page.getAttribute("#app", "data-mode"), "heat");
      assert.match(await page.textContent("#ribbon-text"), /^Programme/);
    });

    await step("tout est à l'arrêt : le panneau le dit et ne propose rien", async () => {
      await page.waitForTimeout(3500);
      await page.click("#power");
      await waitConfirmed(page);
      await openAiring();
      assert.equal(await text(page, "#airing .notice"), "Toutes les pièces sont déjà à l'arrêt.");
      assert.ok(await button("10 min").isDisabled());
      await button("Fermer").click();
    });

    await step("aucune erreur dans la console", async () => assert.deepEqual([...page.errors, ...other.errors], []));
  } finally {
    await page.context().close();
    await other.context().close();
    await server.close();
  }
}

async function airingTrouble(browser) {
  console.log("Aération quand Atlantic ne suit pas");
  const server = await startServer({ airingMs: 4_000 });
  const page = await openPage(browser);
  const ribbon = (hasText) => page.locator("#ribbon-text", { hasText }).waitFor(CONFIRMED);
  const reload = async () => {
    await page.click("#open-more");
    await page.click("#refresh");
    await page.keyboard.press("Escape");
  };
  const air = async () => {
    await page.click("#open-airing");
    await page.locator("#airing button", { hasText: "10 min" }).click();
  };
  try {
    await signIn(page, server.url);

    await step("Atlantic saturé : l'écran dit que l'unité tourne encore", async () => {
      server.atlantic.writeStatus = 429;
      await air();
      await ribbon("Arrêt en cours pour aérer…");
      assert.equal(await page.getAttribute("#app", "data-mode"), "heat");
      await page.click("#ribbon");
      await page.waitForSelector("dialog#airing[open]");
      assert.match(await text(page, "#airing .group__help"), /pas encore confirmé l'arrêt : Chambre/);
      assert.equal(await page.locator("#airing li").count(), 0, "aucune pièce n'est encore en pause");
      assert.ok(await page.isVisible("#airing button:has-text(\"Annuler l'aération\")"));
      await page.keyboard.press("Escape");
    });

    await step("Atlantic répond de nouveau : Cocon arrête l'unité tout seul", async () => {
      server.atlantic.writeStatus = null;
      await page.waitForTimeout(6000);
      await reload();
      await ribbon(/^Aération jusqu'à/);
      await page.waitForTimeout(1500);
      await reload();
      await page.waitForFunction(() => document.getElementById("app").dataset.mode === "off", null, CONFIRMED);
    });

    await step("puis la pièce se rallume comme prévu", async () => {
      await page.waitForTimeout(12_000);
      await reload();
      await page.waitForFunction(() => document.getElementById("app").dataset.mode === "heat", null, CONFIRMED);
      await ribbon(/^Programme/);
    });

    await step("unité qui ne s'arrête pas : l'écran le dit, et l'aération s'annule", async () => {
      server.atlantic.writeStatus = 429;
      await air();
      await ribbon("Arrêt en cours pour aérer…");
      await page.waitForTimeout(14_000);
      await reload();
      await ribbon("Une pièce ne s'arrête pas");
      await page.click("#ribbon");
      assert.match(await text(page, "#airing .group__help"), /Toujours en marche.*Chambre.*télécommande/);
      server.atlantic.writeStatus = null;
      await page.locator("#airing button", { hasText: "Annuler l'aération" }).click();
      await waitConfirmed(page);
      await ribbon(/^Programme/);
      assert.ok(await page.isVisible("#open-airing"));
    });

    await step("serveurs d'Atlantic en erreur : rien n'est annoncé, le message est clair", async () => {
      server.atlantic.writeStatus = 500;
      await air();
      await page.locator("#send-line", { hasText: /serveurs d'Atlantic.*HTTP 500/ }).waitFor(CONFIRMED);
      assert.match(await page.textContent("#ribbon-text"), /^Programme/);
      assert.ok(await page.isVisible("#open-airing"));
      assert.equal(await page.getAttribute("#app", "data-mode"), "heat");
    });

    await step("aucune erreur dans la console", async () =>
      assert.deepEqual(page.errors.filter((message) => !message.includes("502")), []));
  } finally {
    await page.context().close();
    await server.close();
  }
}

async function openPhone(browser, phone, before = () => {}) {
  const page = await openPage(browser);
  await page.context().grantPermissions(["notifications"]);
  await page.addInitScript((subscription) => {
    const KEY = "essai.abonnement";
    const current = () => ({
      ...subscription,
      toJSON: () => subscription,
      unsubscribe: async () => localStorage.removeItem(KEY),
    });
    PushManager.prototype.getSubscription = async () => (localStorage.getItem(KEY) ? current() : null);
    PushManager.prototype.subscribe = async ({ applicationServerKey }) => {
      if (!navigator.userActivation.isActive) throw new DOMException("sans appui", "NotAllowedError");
      localStorage.setItem(KEY, applicationServerKey);
      return current();
    };
  }, phone.subscription);
  await page.addInitScript(before);
  return page;
}

async function notifications() {
  console.log("Notifications");
  const browser = await chromium.launch({ channel: "chromium" });
  const server = await startServer({ airingMs: 7_000 });
  const phone = await fakePhone();
  const page = await openPhone(browser, phone);
  const { received } = server.apple;
  const toggle = (target = page) => target.locator("#notifications .switch");
  const openMenu = async (target = page) => {
    await target.click("#open-more");
    await target.waitForSelector("dialog#more[open]");
  };
  const closeMenu = async () => {
    await page.keyboard.press("Escape");
    await page.waitForTimeout(300);
  };
  const is = (value, target = page) => target.locator(`#notifications .switch[aria-checked=${value}]:enabled`).waitFor(CONFIRMED);
  const read = async (request) => (await phone.decrypt(request.body)).notification;
  try {
    await signIn(page, server.url);

    await step("rien n'est activé ni envoyé sans votre appui", async () => {
      await openMenu();
      await is(false);
      assert.match(await text(page, "#notifications .option__help"), /^2 min avant la fin d'une aération/);
      assert.equal(received.length, 0);
    });

    await step("Apple refuse l'essai : l'écran le dit et le réglage reste coupé", async () => {
      server.apple.status = 403;
      await toggle().click();
      await is(false);
      assert.match(await text(page, "#notifications [role=alert]"), /code 403/);
      server.apple.status = 201;
      received.length = 0;
    });

    await step("activer : une notification d'essai arrive, le réglage s'allume", async () => {
      await toggle().click();
      await is(true);
      assert.equal(received.length, 1);
      assert.equal((await read(received[0])).title, "Notifications activées");
      assert.ok(await page.isHidden("#notifications [role=alert]"));
      await closeMenu();
    });

    await step("l'appli rouverte garde le réglage, sans nouvel essai", async () => {
      await page.reload();
      await page.waitForSelector("#dial:not([hidden])");
      await openMenu();
      await is(true);
      assert.equal(received.length, 1);
      await closeMenu();
    });

    await step("aération : le téléphone est prévenu avant que la pièce ne se rallume", async () => {
      await page.click("#open-airing");
      await page.locator("#airing button", { hasText: "10 min" }).click();
      await waitConfirmed(page);
      const deadline = Date.now() + 12_000;
      while (received.length < 2 && Date.now() < deadline) await page.waitForTimeout(100);
      const notice = await read(received[1]);
      assert.equal(notice.title, "Fin de l'aération dans 2 min");
      assert.equal(notice.navigate, `${server.url}/`);
      const during = await page.evaluate(async () => (await (await fetch("/api/state")).json()).airing);
      assert.equal(during.rooms.length, 1, "la pièce est encore en pause");
      await page.waitForTimeout(11_000);
      const after = await page.evaluate(async () => (await (await fetch("/api/state")).json()).airing);
      assert.equal(after, null, "la pièce s'est rallumée");
      assert.equal(received.length, 2);
    });

    await step("le script de fond affiche la notification reçue", async () => {
      const cdp = await page.context().newCDPSession(page);
      const registration = new Promise((resolve) =>
        cdp.on("ServiceWorker.workerRegistrationUpdated", ({ registrations }) => registrations[0] && resolve(registrations[0].registrationId)),
      );
      await cdp.send("ServiceWorker.enable");
      await cdp.send("ServiceWorker.deliverPushMessage", {
        origin: server.url,
        registrationId: await registration,
        data: JSON.stringify(await phone.decrypt(received[1].body)),
      });
      await page.waitForTimeout(500);
      const shownTitles = await page.evaluate(async () =>
        (await (await navigator.serviceWorker.ready).getNotifications()).map((n) => [n.title, n.body]),
      );
      assert.deepEqual(shownTitles, [["Fin de l'aération dans 2 min", "Fermez les fenêtres : la pompe à chaleur va redémarrer."]]);
    });

    await step("couper le réglage efface l'adresse du téléphone", async () => {
      await openMenu();
      await is(true);
      await toggle().click();
      await is(false);
      assert.deepEqual(await server.notifier.devices(), []);
    });

    await step("se déconnecter efface aussi l'adresse", async () => {
      await toggle().click();
      await is(true);
      assert.equal((await server.notifier.devices()).length, 1);
      await page.click("#signout");
      await page.waitForSelector("#access-key");
      assert.deepEqual(await server.notifier.devices(), []);
    });

    await step("notifications refusées ou impossibles : l'écran explique quoi faire", async () => {
      const cases = [
        [() => Object.defineProperty(Notification, "permission", { get: () => "denied" }), /Réglages › Notifications/],
        [() => delete window.PushManager, /icône sur l'écran d'accueil/],
      ];
      for (const [before, expected] of cases) {
        const other = await openPhone(browser, phone, before);
        await signIn(other, server.url);
        await openMenu(other);
        await other.locator("#notifications .option__help", { hasText: expected }).waitFor(CONFIRMED);
        assert.ok(await toggle(other).isDisabled());
        assert.deepEqual(other.errors, []);
        await other.context().close();
      }
    });

    await step("aucune erreur dans la console", async () =>
      assert.deepEqual(page.errors.filter((message) => !message.includes("502")), []));
  } finally {
    await browser.close();
    await server.close();
  }
}

/* ---------- 2. Atlantic qui ne confirme pas ---------- */

async function silentAtlantic(browser) {
  console.log("Atlantic sans confirmation");
  const server = await startServer({ silent: true });
  const page = await openPage(browser);
  try {
    await signIn(page, server.url);
    await page.locator("#tabs .tab").nth(1).click();
    await page.waitForTimeout(400);

    await step("sans confirmation, l'écran garde son état", async () => {
      assert.equal(await page.getAttribute("#app", "data-mode"), "off");
      await page.click("#power");
      // Le relais suit l'exécution une dizaine de secondes, puis répond « pas encore confirmé ».
      await page.locator("#send-line", { hasText: "pas encore confirmé" }).waitFor({ timeout: 20_000 });
      assert.equal(await page.getAttribute("#app", "data-mode"), "off");
      assert.equal(await page.getAttribute("#power", "aria-busy"), "false");
      assert.doesNotMatch(await text(page, "#dial-state"), /ENVOI/);
    });

    await step("puis il change quand la lecture suivante montre le nouveau mode", async () => {
      await page.waitForFunction(() => document.getElementById("app").dataset.mode !== "off", null, { timeout: 15_000 });
    });

    await step("aucune erreur dans la console", async () => assert.deepEqual(page.errors, []));
  } finally {
    await page.context().close();
    await server.close();
  }
}

async function slowAtlantic(browser) {
  console.log("Atlantic qui exécute sans le dire à temps");
  const server = await startServer();
  const page = await openPage(browser);
  try {
    await signIn(page, server.url);
    server.atlantic.answerDelayMs = 60_000;

    await step("réponse trop lente : l'action est confirmée dès qu'elle se voit, sans erreur", async () => {
      assert.notEqual(await page.getAttribute("#app", "data-mode"), "off");
      await page.click("#power");
      await page.locator("#send-line", { hasText: "Confirmé" }).waitFor({ timeout: 10_000 });
      assert.equal(await page.getAttribute("#app", "data-mode"), "off");
    });

    await step("aucune erreur dans la console", async () => assert.deepEqual(page.errors, []));
  } finally {
    await page.context().close();
    await server.close();
  }
}

/* ---------- 3. Mise en page ---------- */

async function layouts(browser, url) {
  console.log("Mise en page");
  const cases = [
    ["petit écran (375 × 667)", { viewport: { width: 375, height: 667 } }],
    ["grand écran (1280 × 800)", { viewport: { width: 1280, height: 800 } }],
    ["animations réduites", { reducedMotion: "reduce" }],
  ];
  for (const [name, options] of cases) {
    await step(`${name} : tient dans l'écran, sans erreur`, async () => {
      const page = await openPage(browser, options);
      await signIn(page, url);
      const { scroll, inner } = await page.evaluate(() => ({ scroll: document.documentElement.scrollHeight, inner: innerHeight }));
      assert.equal(scroll, inner);
      const spare = await page.evaluate(() =>
        [...document.querySelectorAll(".tab__sub")].map((text) => text.parentElement.offsetWidth - text.getBoundingClientRect().width),
      );
      assert.ok(spare.length === 2 && spare.every((width) => width >= 4), `texte des onglets trop large : ${spare}`);
      assert.deepEqual(page.errors, []);
      await page.context().close();
    });
  }
}

/* ---------- 4. Accessibilité ---------- */

async function accessibility(browser, url) {
  for (const colorScheme of ["light", "dark"]) {
    console.log(`Accessibilité (${colorScheme === "light" ? "clair" : "sombre"})`);
    // La politique de sécurité bloque les scripts ajoutés : on l'écarte pour ce seul outil.
    const page = await openPage(browser, { colorScheme, bypassCSP: true });
    const audit = (name) =>
      step(`${name} : aucun problème`, async () => {
        await page.addScriptTag({ content: AXE });
        const violations = await page.evaluate(async () =>
          (await window.axe.run(document, { resultTypes: ["violations"] })).violations.map(
            (v) => `${v.id} (${v.nodes.map((n) => n.target.join(" ")).join(", ")})`,
          ),
        );
        assert.deepEqual(violations, []);
      });
    const sheet = async (name, open) => {
      await open();
      await page.waitForSelector("dialog[open]");
      await page.waitForTimeout(400);
      await audit(name);
      await page.keyboard.press("Escape"); // ferme le panneau (dialogue natif)
      await page.waitForTimeout(300);
    };

    await page.goto(url);
    await page.waitForSelector("#access-key");
    await audit("connexion");
    await signIn(page, url);
    await audit("accueil");
    await page.locator("#tabs .tab").nth(1).click();
    await page.waitForTimeout(400);
    await audit("accueil, autre pièce");
    for (const [index, name] of ["Mode", "Vitesse", "Volets", "Options"].entries()) {
      await sheet(`panneau ${name}`, () => page.locator("#tiles .tile").nth(index).click());
    }
    await sheet("éditeur de programme", async () => {
      await page.click("#ribbon");
      await page.locator("#sheet button", { hasText: "Modifier le programme" }).click();
    });
    await sheet("absence", () => page.click("#open-absence-top"));
    await sheet("aérer", () => page.click("#open-airing"));
    await sheet("menu « … »", () => page.click("#open-more"));
    await page.goto(`${url}/diagnostic`);
    await page.waitForSelector("#report:not([hidden])");
    await audit("diagnostic");
    await page.context().close();
  }
}

/* ---------- Lancement ---------- */

const server = await startServer();
const browser = await chromium.launch();
let failed = false;
try {
  await journey(browser, server.url);
  await programPanel(browser);
  await ecoHours(browser);
  await airing(browser);
  await airingTrouble(browser);
  await notifications();
  await silentAtlantic(browser);
  await slowAtlantic(browser);
  await layouts(browser, server.url);
  await accessibility(browser, server.url);
  console.log(`\n${passed} vérifications réussies.`);
} catch (err) {
  failed = true;
  console.error(`\n${err.message}`);
} finally {
  await browser.close();
  await server.close();
}
process.exit(failed ? 1 : 0);
