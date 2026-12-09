<?php

if (trait_exists('Util', false)) {
    return;
}

trait Util
{
    public static function clean(string $s): string
    {
        return 'plugin:' . trim($s);
    }
}
