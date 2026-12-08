<?php

namespace App\Tests\Fixtures\Controller;

use Symfony\Component\HttpFoundation\Response;
use Symfony\Component\Routing\Attribute\Route;

class DummyController
{
    #[Route('/dummy', name: 'dummy')]
    public function index(): Response
    {
        return new Response('dummy');
    }
}
