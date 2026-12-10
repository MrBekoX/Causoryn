<?php

namespace Acme\Compat {
    if (\class_exists(Slugger::class, false)) {
        return;
    }

    class Slugger
    {
        public static function slug(string $t): string { return 'plugin:' . $t; }
    }
}
