<?php
namespace {
    define('LEGACY_BOOTED', true);
}

namespace App\Controller {
    use Symfony\Component\Routing\Attribute\Route;

    abstract class GuardedBase
    {
        #[Route('/other-list')]
        public function list()
        {
            return 'other guarded';
        }
    }

    trait GuardedTrait
    {
        #[Route('/other-shown')]
        public function shown()
        {
            return 'other trait';
        }
    }
}

namespace App\Controller {
    use Symfony\Component\Routing\Attribute\Route;

    abstract class LegacyBase
    {
        #[Route('/other-legacy')]
        public function list()
        {
            return 'other legacy';
        }
    }
}
