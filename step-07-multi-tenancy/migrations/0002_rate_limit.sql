-- Rate-limit counters for sign-in and sign-up, kept in D1 so every Worker copy shares them.
create table "rateLimit" ("id" text not null primary key, "key" text not null unique, "count" integer not null, "lastRequest" bigint not null);
