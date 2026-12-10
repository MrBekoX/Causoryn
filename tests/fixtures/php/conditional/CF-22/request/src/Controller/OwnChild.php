<?php

namespace App\Controller;

use Symfony\Component\Routing\Attribute\Route;

#[Route('/own')]
final class OwnChild extends GuardedBase
{
    #[Route('/extra')]
    public function extra()
    {
        return 'own';
    }
}
