/** Base classes that make a PHP class a PHPUnit test class (PHPUnit itself and the framework bridges built on it). */
export const TEST_BASES: readonly string[] = [
  "PHPUnit\\Framework\\TestCase",
  "Illuminate\\Foundation\\Testing\\TestCase",
  "Orchestra\\Testbench\\TestCase",
  "Symfony\\Bundle\\FrameworkBundle\\Test\\KernelTestCase",
  "Symfony\\Bundle\\FrameworkBundle\\Test\\WebTestCase",
];
