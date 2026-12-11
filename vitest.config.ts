import { defineConfig } from "vitest/config";

// Os testes com banco (fluxo e consulta-manual) usam o mesmo TEST_DATABASE_URL e limpam as
// tabelas antes de cada caso: arquivos em paralelo apagariam os dados uns dos outros.
export default defineConfig({ test: { fileParallelism: false } });
