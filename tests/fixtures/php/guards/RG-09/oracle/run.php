<?php
require __DIR__ . '/../request/Stringable.php';
require __DIR__ . '/../request/Use.php';
try { echo (new UseCompat())->go(), PHP_EOL; } catch (Error $e) { echo get_class($e), ': ', $e->getMessage(), PHP_EOL; }
