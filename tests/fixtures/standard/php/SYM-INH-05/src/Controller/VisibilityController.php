<?php

namespace App\Controller;

use Symfony\Bundle\FrameworkBundle\Controller\AbstractController;
use Symfony\Component\HttpFoundation\Response;
use Symfony\Component\Routing\Attribute\Route;

final class VisibilityController extends AbstractController
{
    #[Route('/protected')]
    protected function a(): Response
    {
        return new Response('a');
    }

    #[Route('/private')]
    private function b(): Response
    {
        return new Response('b');
    }

    #[Route('/static')]
    public static function c(): Response
    {
        return new Response('c');
    }
}
