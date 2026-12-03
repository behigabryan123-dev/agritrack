/**
 * Database-rule checks for the paper's Table 5 (BR2, BR3, BR4, ...).
 *
 * This script builds a throwaway SQLite database from the committed Prisma
 * migrations, seeds the default categories, runs the checks, and removes the
 * database again - including when a check fails. It never opens prisma/dev.db.
 *
 * Run with: pnpm test:db
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import * as nodeModule from "node:module";
import { after, before, test } from "node:test";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { PrismaClient } from "@prisma/client";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const databaseUrl = "file:./test-check.db";
const databasePath = join(projectRoot, "prisma", "test-check.db");

// Set this before the Prisma CLI or client is created. The URL is resolved
// relative to prisma/schema.prisma, exactly like the app's dev database.
process.env.DATABASE_URL = databaseUrl;

// lib/validation.ts uses the app's "@/" import alias. Node's test runner does
// not read tsconfig paths, so map the alias while importing the app modules.
// registerHooks is in Node 22.15+, but @types/node here is v20, hence the cast.
type ResolveContext = { parentURL?: string; conditions?: string[] };
type ResolveResult = { url: string; shortCircuit?: boolean };
type RegisterHooks = (hooks: {
  resolve?: (
    specifier: string,
    context: ResolveContext,
    nextResolve: (
      specifier: string,
      context: ResolveContext,
    ) => ResolveResult,
  ) => ResolveResult;
}) => void;

const registerHooks = (
  nodeModule as unknown as { registerHooks: RegisterHooks }
).registerHooks;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith("@/")) {
      const base = join(projectRoot, specifier.slice(2));
      for (const candidate of [base, `${base}.ts`, `${base}.tsx`]) {
        if (existsSync(candidate)) {
          return { url: pathToFileURL(candidate).href, shortCircuit: true };
        }
      }
    }
    return nextResolve(specifier, context);
  },
});

const { parseAmountToCents } = await import("@/lib/money");
const { categorySchema, expenseSchema, harvestSchema } = await import(
  "@/lib/validation"
);

const pnpm = process.platform === "win32" ? "pnpm.cmd" : "pnpm";
let prisma: PrismaClient;

function removeTestDatabase() {
  for (const suffix of ["", "-journal", "-wal", "-shm"]) {
    rmSync(`${databasePath}${suffix}`, { force: true });
  }
}

function runPrisma(args: string[]) {
  const result = spawnSync(pnpm, ["prisma", ...args], {
    cwd: projectRoot,
    env: { ...process.env, DATABASE_URL: databaseUrl },
    stdio: "inherit",
  });

  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(
      `pnpm prisma ${args.join(" ")} failed with exit code ${result.status}`,
    );
  }
}

before(async () => {
  removeTestDatabase();

  try {
    runPrisma(["migrate", "deploy"]);
    runPrisma(["db", "seed"]);

    prisma = new PrismaClient({
      datasources: { db: { url: databaseUrl } },
    });
    await prisma.$connect();

    const categoryCount = await prisma.category.count();
    assert.equal(
      categoryCount,
      9,
      "the seed should install the nine default categories",
    );
  } catch (error) {
    await prisma?.$disconnect();
    removeTestDatabase();
    throw error;
  }
});

after(async () => {
  await prisma?.$disconnect();
  removeTestDatabase();
});

// Last-resort cleanup if the test process exits before the after hook runs.
process.once("exit", removeTestDatabase);

const defaultStartDate = new Date("2026-01-01T00:00:00.000Z");
const defaultExpenseDate = new Date("2026-02-01T00:00:00.000Z");

function uniqueName(prefix: string) {
  return `${prefix}-${crypto.randomUUID()}`;
}

async function seedCategory() {
  return prisma.category.findUniqueOrThrow({ where: { name: "Seeds" } });
}

async function makeHarvest(
  overrides: {
    name?: string;
    crop?: string | null;
    startDate?: Date;
    endDate?: Date | null;
    status?: string;
    notes?: string | null;
  } = {},
) {
  return prisma.harvest.create({
    data: {
      name: uniqueName("Test harvest"),
      startDate: defaultStartDate,
      ...overrides,
    },
  });
}

async function makeExpense(
  data: {
    harvestId: string;
    categoryId: string;
    amountCents?: number;
    date?: Date;
    description?: string | null;
  },
) {
  return prisma.expense.create({
    data: {
      amountCents: 25000,
      date: defaultExpenseDate,
      ...data,
    },
  });
}

/**
 * Runs every write, records any that the database accepted, and fails once
 * with the full list so a failing rule test shows every hole at a glance.
 */
async function assertAllRejected(
  operations: Array<{ label: string; run: () => Promise<unknown> }>,
) {
  const accepted: string[] = [];

  for (const { label, run } of operations) {
    try {
      await run();
      accepted.push(label);
    } catch {
      // Expected: the database rejected the write.
    }
  }

  assert.deepEqual(
    accepted,
    [],
    `The database accepted writes that should be blocked: ${accepted.join(
      "; ",
    )}`,
  );
}

test("BR2: an end date before the start date is rejected", async () => {
  await assert.rejects(
    makeHarvest({
      startDate: new Date("2026-06-10T00:00:00.000Z"),
      endDate: new Date("2026-06-09T00:00:00.000Z"),
    }),
    "a harvest ending before it starts should be rejected",
  );
});

test("BR3: harvest status must be ACTIVE or CLOSED", async () => {
  const active = await makeHarvest({ status: "ACTIVE" });
  const closed = await makeHarvest({ status: "CLOSED" });

  assert.equal(active.status, "ACTIVE");
  assert.equal(closed.status, "CLOSED");

  await assert.rejects(
    makeHarvest({ status: "DONE" }),
    "status DONE should be rejected",
  );
});

test("BR4: a closed harvest rejects expense and harvest writes", async () => {
  const category = await seedCategory();
  const closed = await makeHarvest({ name: "BR4 closed harvest" });
  const active = await makeHarvest({ name: "BR4 active harvest" });

  const expenseToUpdate = await makeExpense({
    harvestId: closed.id,
    categoryId: category.id,
  });
  const expenseToDelete = await makeExpense({
    harvestId: closed.id,
    categoryId: category.id,
  });
  const expenseToMoveOut = await makeExpense({
    harvestId: closed.id,
    categoryId: category.id,
  });
  const expenseToMoveIn = await makeExpense({
    harvestId: active.id,
    categoryId: category.id,
  });

  await prisma.harvest.update({
    where: { id: closed.id },
    data: { status: "CLOSED" },
  });

  await assertAllRejected([
    {
      label: "inserting an expense into a closed harvest",
      run: () =>
        makeExpense({ harvestId: closed.id, categoryId: category.id }),
    },
    {
      label: "updating an expense of a closed harvest",
      run: () =>
        prisma.expense.update({
          where: { id: expenseToUpdate.id },
          data: { amountCents: 99900 },
        }),
    },
    {
      label: "deleting an expense of a closed harvest",
      run: () =>
        prisma.expense.delete({ where: { id: expenseToDelete.id } }),
    },
    {
      label: "moving an expense into a closed harvest",
      run: () =>
        prisma.expense.update({
          where: { id: expenseToMoveIn.id },
          data: { harvestId: closed.id },
        }),
    },
    {
      label: "moving an expense out of a closed harvest",
      run: () =>
        prisma.expense.update({
          where: { id: expenseToMoveOut.id },
          data: { harvestId: active.id },
        }),
    },
    {
      label: "editing a closed harvest",
      run: () =>
        prisma.harvest.update({
          where: { id: closed.id },
          data: { name: "Renamed closed harvest" },
        }),
    },
    {
      label: "deleting a closed harvest",
      run: () => prisma.harvest.delete({ where: { id: closed.id } }),
    },
  ]);
});

test("BR5: a duplicate category name is rejected", async () => {
  const name = uniqueName("BR5 duplicate category");

  await prisma.category.create({ data: { name, color: "#112233" } });

  await assert.rejects(
    prisma.category.create({ data: { name, color: "#445566" } }),
    "a second category with the same name should be rejected",
  );
});

test("BR6: deleting a category used by an expense is rejected", async () => {
  const category = await prisma.category.create({
    data: { name: uniqueName("BR6 used category"), color: "#112233" },
  });
  const harvest = await makeHarvest();
  await makeExpense({ harvestId: harvest.id, categoryId: category.id });

  await assert.rejects(
    prisma.category.delete({ where: { id: category.id } }),
    "a category still used by an expense should not be deletable",
  );
});

test("BR8: an expense without a harvest or without a category is rejected", async () => {
  const category = await seedCategory();
  const harvest = await makeHarvest();

  await assert.rejects(
    makeExpense({
      harvestId: "missing-harvest",
      categoryId: category.id,
    }),
    "an expense without an existing harvest should be rejected",
  );

  await assert.rejects(
    makeExpense({
      harvestId: harvest.id,
      categoryId: "missing-category",
    }),
    "an expense without an existing category should be rejected",
  );
});

test("BR10: amountCents of zero and negative values are rejected", async () => {
  const category = await seedCategory();
  const harvest = await makeHarvest();

  await assert.rejects(
    makeExpense({
      harvestId: harvest.id,
      categoryId: category.id,
      amountCents: 0,
    }),
    "an amount of zero should be rejected",
  );

  await assert.rejects(
    makeExpense({
      harvestId: harvest.id,
      categoryId: category.id,
      amountCents: -1,
    }),
    "a negative amount should be rejected",
  );

  const valid = await makeExpense({
    harvestId: harvest.id,
    categoryId: category.id,
    amountCents: 1,
  });
  assert.equal(valid.amountCents, 1);
});

test("BR14: reopening changes only the status", async () => {
  const combined = await makeHarvest({ name: "BR14 combined change" });
  await prisma.harvest.update({
    where: { id: combined.id },
    data: { status: "CLOSED" },
  });

  await assert.rejects(
    prisma.harvest.update({
      where: { id: combined.id },
      data: { status: "ACTIVE", name: "Renamed while reopening" },
    }),
    "reopening together with a rename should be rejected",
  );

  const reopenOnly = await makeHarvest({
    name: "BR14 reopen only",
    crop: "Rice",
    notes: "Keep these details",
  });
  await prisma.harvest.update({
    where: { id: reopenOnly.id },
    data: { status: "CLOSED" },
  });

  const before = await prisma.harvest.findUniqueOrThrow({
    where: { id: reopenOnly.id },
  });
  const after = await prisma.harvest.update({
    where: { id: reopenOnly.id },
    data: { status: "ACTIVE" },
  });

  assert.equal(after.status, "ACTIVE");
  assert.deepEqual(
    { ...after, status: "CLOSED" },
    before,
    "reopening should not change any field other than the status",
  );
});

test("ACTIVE harvest: expenses work and deleting the harvest removes them", async () => {
  const category = await seedCategory();
  const harvest = await makeHarvest({ name: "Active harvest behavior" });

  const added = await makeExpense({
    harvestId: harvest.id,
    categoryId: category.id,
  });
  assert.equal(added.harvestId, harvest.id);

  const edited = await prisma.expense.update({
    where: { id: added.id },
    data: { amountCents: 4321, description: "Edited expense" },
  });
  assert.equal(edited.amountCents, 4321);
  assert.equal(edited.description, "Edited expense");

  const toDelete = await makeExpense({
    harvestId: harvest.id,
    categoryId: category.id,
  });
  await prisma.expense.delete({ where: { id: toDelete.id } });
  assert.equal(
    await prisma.expense.count({ where: { harvestId: harvest.id } }),
    1,
  );

  await prisma.harvest.delete({ where: { id: harvest.id } });
  assert.equal(
    await prisma.expense.count({ where: { harvestId: harvest.id } }),
    0,
    "deleting an active harvest should delete its expenses",
  );
});

test("Zod: parseAmountToCents accepts valid amounts", () => {
  assert.equal(parseAmountToCents("250"), 25000);
  assert.equal(parseAmountToCents("1,234.5"), 123450);
  assert.equal(parseAmountToCents("₱250.00"), 25000);
});

test("Zod: parseAmountToCents rejects invalid amounts", () => {
  for (const input of ["0", "-5", "1.234", "abc", ""]) {
    assert.equal(
      parseAmountToCents(input),
      null,
      `"${input}" should not parse as an amount`,
    );
  }
});

test("Zod: harvestSchema rejects a 121-character name", () => {
  const result = harvestSchema.safeParse({
    name: "a".repeat(121),
    startDate: "2026-01-01",
  });

  assert.equal(result.success, false);
});

test("Zod: harvestSchema rejects an end date before the start date", () => {
  const result = harvestSchema.safeParse({
    name: "Valid harvest",
    startDate: "2026-06-10",
    endDate: "2026-06-09",
  });

  assert.equal(result.success, false);
});

test("Zod: categorySchema rejects invalid colors and lower-cases a valid one", () => {
  assert.equal(
    categorySchema.safeParse({ name: "Invalid short", color: "#12345" })
      .success,
    false,
  );
  assert.equal(
    categorySchema.safeParse({ name: "Named color", color: "red" }).success,
    false,
  );

  const parsed = categorySchema.parse({
    name: "Valid color",
    color: "#16A34A",
  });
  assert.equal(parsed.color, "#16a34a");
});

test("Zod: expenseSchema rejects a 501-character description", () => {
  const result = expenseSchema.safeParse({
    amount: "250",
    categoryId: "category-id",
    date: "2026-01-01",
    description: "x".repeat(501),
  });

  assert.equal(result.success, false);
});
