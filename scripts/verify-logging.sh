#!/bin/bash
set -e

echo "--- Verifying Build Integrity ---"

# 1. Verify npm run build exits with code 0
echo "Running build..."
npm run build
if [ $? -eq 0 ]; then
    echo "✅ Build successful."
else
    echo "❌ Build failed."
    exit 1
fi

# 2. Assert logger output is valid JSON, one line per record, with the
#    fields the ELK/Filebeat pipeline requires (#2687). The wire field is
#    `time`, not `timestamp` - see docs/ELK_STACK.md.
echo "Verifying logger output format..."
node -e "const logger = require('./dist/src/utils/logger').default; logger.info('test message')" > test_log.txt
if jq . test_log.txt > /dev/null 2>&1; then
    echo "✅ Logger output is valid JSON."
else
    echo "❌ Logger output is NOT valid JSON."
    rm test_log.txt
    exit 1
fi

LINE_COUNT=$(wc -l < test_log.txt | tr -d ' ')
if [ "$LINE_COUNT" -eq 1 ]; then
    echo "✅ Logger output is a single NDJSON line."
else
    echo "❌ Logger output spans $LINE_COUNT lines; expected exactly 1 (broken NDJSON framing)."
    rm test_log.txt
    exit 1
fi

MISSING_FIELDS=""
for field in time level service msg; do
    if ! jq -e "has(\"$field\")" test_log.txt > /dev/null 2>&1; then
        MISSING_FIELDS="$MISSING_FIELDS $field"
    fi
done
if [ -z "$MISSING_FIELDS" ]; then
    echo "✅ Logger output has all required fields (time, level, service, msg)."
else
    echo "❌ Logger output is missing required field(s):$MISSING_FIELDS"
    rm test_log.txt
    exit 1
fi
rm test_log.txt

# 2b. Assert a multi-line error stack trace stays framed as a single NDJSON
# line (the stack is escaped into a JSON string value, not emitted raw).
echo "Verifying multi-line stack traces don't break NDJSON framing..."
node -e "
const logger = require('./dist/src/utils/logger').default;
const err = new Error('simulated failure');
err.stack = 'Error: simulated failure\n    at a (x.js:1:1)\n    at b (y.js:2:2)';
logger.error('stack trace test', { err });
" > stack_log.txt
STACK_LINE_COUNT=$(wc -l < stack_log.txt | tr -d ' ')
if [ "$STACK_LINE_COUNT" -eq 1 ] && jq -e '.err.stack | contains("\n")' stack_log.txt > /dev/null 2>&1; then
    echo "✅ Multi-line stack trace preserved inside a single NDJSON line."
else
    echo "❌ Multi-line stack trace broke NDJSON framing."
    rm stack_log.txt
    exit 1
fi
rm stack_log.txt

# 3. Check LOG_LEVEL environment variable
echo "Verifying LOG_LEVEL respect..."
export LOG_LEVEL=error
node -e "const logger = require('./dist/src/utils/logger').default; logger.info('should not show'); logger.error('should show')" > level_test.txt
LOG_COUNT=$(grep -c "should show" level_test.txt || true)
NO_SHOW_COUNT=$(grep -c "should not show" level_test.txt || true)

if [ "$LOG_COUNT" -eq 1 ] && [ "$NO_SHOW_COUNT" -eq 0 ]; then
    echo "✅ LOG_LEVEL is correctly respected."
else
    echo "❌ LOG_LEVEL check failed."
    rm level_test.txt
    exit 1
fi
rm level_test.txt

echo "--- All checks passed! ---"
