<?php

namespace App\Controller;

use Symfony\Component\Routing\Attribute\Route;

abstract class LegacyBase
{
    #[Route('/list')]
    public function list()
    {
        return 'request legacy';
    }
}
