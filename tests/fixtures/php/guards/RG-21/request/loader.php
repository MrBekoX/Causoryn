<?php

namespace Acme;

use Acme\Compat\Slugger as S;

if (! class_exists(S::class)) {
    require __DIR__ . '/Compat/Slugger.php';
}
