#!/usr/bin/env bash
# Runs the tests of the composition decoder that need no device nor Android SDK, only a JDK:
# VideoCompositionItemDecoder is compiled against fakes of the Android classes it uses (fakes/).
set -euo pipefail

cd "$(dirname "$0")"
sources=../../src/main/java/com/azzapp/rnskv
out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT

javac -nowarn -d "$out" \
  $(find fakes com -name '*.java') \
  "$sources/VideoComposition.java" \
  "$sources/TimeHelpers.java" \
  "$sources/VideoCompositionItemDecoder.java"
java -cp "$out" com.azzapp.rnskv.VideoCompositionItemDecoderTest
