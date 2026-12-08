<?php

namespace App\Controller;

use Symfony\Bundle\FrameworkBundle\Controller\AbstractController;
use Symfony\Component\HttpFoundation\Response;
use Symfony\Component\Routing\Attribute\Route;

final class DebugController extends AbstractController
{
    #[Route('/_debug', env: 'dev')]
    public function a(): Response
    {
        return new Response('a');
    }

    #[Route('/_always')]
    public function b(): Response
    {
        return new Response('b');
    }
}
