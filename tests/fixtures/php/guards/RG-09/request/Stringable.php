<?php

if (\PHP_VERSION_ID >= 80000) {
    return;
}

class Compat implements \Countable
{
    public static function make(): string { return 'plugin'; }
    public function count(): int { return 0; }
}
