# syntax=docker/dockerfile:1
# Multi-stage build — NODE-D15 (pinned node:22-alpine), NODE-D21 (non-root, omit dev deps).

FROM --platform=$TARGETARCH node:22-alpine AS base
WORKDIR /app

# --- The stages that only build run on the build machine's own chip ($BUILDPLATFORM), never under
# emulation: the compiled JavaScript in dist is the same on either chip. The production packages are
# installed once for the chip of each half the image carries, so a package that brings native code
# gets the build for that chip. ---
FROM --platform=$BUILDPLATFORM node:22-alpine AS build-base
WORKDIR /app

# --- Full dependencies (incl. devDeps) for the build ---
FROM build-base AS deps
RUN apk add --no-cache libc6-compat
COPY package.json package-lock.json ./
RUN npm ci

# --- Compile TypeScript -> dist (nest build) ---
FROM build-base AS builder
COPY --from=deps /app/node_modules ./node_modules
COPY . .
RUN npm run build

# --- Production dependencies only (NODE-D21: npm ci --omit=dev) ---
# First on the build machine's own chip, for the chip of the half being built, so no Node.js runs
# under emulation, which can crash it. With a package that must run a script on the image's own chip
# nothing is installed here. The build's log says which of the two it was, and why.
FROM build-base AS prod-packages
ARG TARGETARCH
COPY package.json package-lock.json ./
COPY docker/ ./docker/
RUN node docker/install-on-the-build-machines-chip.js "$TARGETARCH"

# What the stage above installed, or else npm ci --omit=dev on the image's own chip, tried up to three
# times, as the emulator can crash and hang it: each number is one try's limit in seconds. Together
# they stay inside the GitHub build's 30 minutes.
FROM base AS prod-deps
COPY --from=prod-packages /app ./
RUN [ -d node_modules ] \
  || { apk add --no-cache libc6-compat && sh docker/install-production-packages.sh 240 480 720; }

# --- Unit tests with coverage (built only for the unit-test-results target, never for the image) ---
# Runs the template's own `npm test`, adding JUnit results (jest-junit) and Cobertura coverage
# (Jest's own reporter), then writes the test command's exit code beside them. The RUN always
# succeeds, so a failing test keeps its results; the build stops on the exit code afterwards.
FROM builder AS unit-tests
# A test file that does not compile is reported in the JUnit file as an error, not left out.
ENV JEST_JUNIT_OUTPUT_DIR=/unit-test-results/test-coverage/unit-tests \
  JEST_JUNIT_REPORT_TEST_SUITE_ERRORS=true
RUN mkdir -p /unit-test-results/test-coverage/unit-tests /unit-test-results/test-coverage/coverage \
  && npm test -- --coverage --coverageReporters=cobertura \
    --coverageDirectory=/unit-test-results/test-coverage/coverage \
    --reporters=default --reporters=jest-junit; \
  echo $? > /unit-test-results/unit-tests-exit-code

# --- The test results alone, for a local export (--target unit-test-results --output type=local) ---
FROM scratch AS unit-test-results
COPY --from=unit-tests /unit-test-results /

# --- Slim runtime image ---
FROM node:22-alpine AS runner
ENV NODE_ENV=production
WORKDIR /app

# Non-root user (uid/gid 1001).
RUN addgroup --system --gid 1001 nodejs \
  && adduser --system --uid 1001 nodejs

COPY --from=prod-deps --chown=nodejs:nodejs /app/node_modules ./node_modules
COPY --from=builder --chown=nodejs:nodejs /app/dist ./dist
COPY --chown=nodejs:nodejs config.*.json ./

USER nodejs

EXPOSE <port-number>

# Hits the root health path (NODE-D12). Uses Node's http (no extra packages).
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "require('http').get('http://127.0.0.1:<port-number>/health/startup',r=>process.exit(r.statusCode===200?0:1)).on('error',()=>process.exit(1))"

CMD ["node", "dist/main.js"]
