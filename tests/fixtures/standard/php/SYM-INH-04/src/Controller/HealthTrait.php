<?php

namespace App\Controller;

use Symfony\Component\HttpFoundation\Response;
use Symfony\Component\Routing\Attribute\Route;

trait HealthTrait
{
    #[Route('/health')]
    public function health(): Response
    {
        return new Response('ok');
    }
}
