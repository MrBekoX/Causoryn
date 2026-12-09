<?php

namespace App\Controller;

use Symfony\Component\Routing\Attribute\Route;

abstract class SolidBase
{
    #[Route('/list')]
    public function list()
    {
        return 'solid';
    }
}
