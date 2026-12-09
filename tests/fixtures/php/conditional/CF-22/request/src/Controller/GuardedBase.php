<?php

namespace App\Controller;

use Symfony\Component\Routing\Attribute\Route;

if (! class_exists('App\Controller\GuardedBase', false)) {
    abstract class GuardedBase
    {
        #[Route('/list')]
        public function list()
        {
            return 'request guarded';
        }
    }
}
