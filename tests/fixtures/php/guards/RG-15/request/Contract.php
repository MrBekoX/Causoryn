<?php

if (interface_exists('Contract', false)) {
    return;
}

interface Contract
{
    public function name(): string;
}

class Impl implements Contract
{
    public static function make(): string { return 'plugin'; }
    public function name(): string { return 'plugin-impl'; }
}
