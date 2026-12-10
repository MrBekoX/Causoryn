<?php

namespace Acme\Compat;

class Slugger
{
    public static function slug(string $t): string { return 'plugin:' . $t; }
}
