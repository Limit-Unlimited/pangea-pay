#!/usr/bin/env bash
# Downloads the Apache Fineract release WAR and the MySQL JDBC driver into .dist/,
# verifying each against its published checksum.
set -euo pipefail

FINERACT_VERSION="${FINERACT_VERSION:-1.16.1}"
CONNECTOR_VERSION="9.1.0"

cd "$(dirname "$0")"
mkdir -p .dist
cd .dist

bundle="apache-fineract-bin-${FINERACT_VERSION}.tar.gz"
if [[ ! -f fineract-provider.war ]]; then
  base="https://downloads.apache.org/fineract/${FINERACT_VERSION}"
  curl -fsSLO "${base}/${bundle}"
  curl -fsSLO "${base}/${bundle}.sha512"
  expected="$(tr -d ' \n' < "${bundle}.sha512" | sed 's/.*://' | tr '[:upper:]' '[:lower:]')"
  actual="$(shasum -a 512 "${bundle}" | cut -d' ' -f1)"
  [[ "${expected}" == "${actual}" ]] || { echo "Checksum mismatch for ${bundle}" >&2; exit 1; }
  tar -xzOf "${bundle}" "apache-fineract-bin-${FINERACT_VERSION}/fineract-provider.war" > fineract-provider.war
  rm -f "${bundle}" "${bundle}.sha512"
fi

connector="mysql-connector-j-${CONNECTOR_VERSION}.jar"
if [[ ! -f "${connector}" ]]; then
  base="https://repo1.maven.org/maven2/com/mysql/mysql-connector-j/${CONNECTOR_VERSION}"
  curl -fsSLO "${base}/${connector}"
  echo "$(curl -fsSL "${base}/${connector}.sha1")  ${connector}" | shasum -a 1 -c -
fi

echo "Fineract ${FINERACT_VERSION} WAR and MySQL driver are ready in .dist/"
