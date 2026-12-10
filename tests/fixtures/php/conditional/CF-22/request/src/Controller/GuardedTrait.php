<?php

namespace App\Controller;

use Symfony\Component\Routing\Attribute\Route;

if (! trait_exists('App\Controller\GuardedTrait', false)) {
    trait GuardedTrait
    {
        #[Route('/shown')]
        public function shown()
        {
            return 'request trait';
        }
    }
}
