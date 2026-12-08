<?php

namespace App\Controller;

use Symfony\Bundle\FrameworkBundle\Controller\AbstractController;
use Symfony\Component\HttpFoundation\Response;
use Symfony\Component\Routing\Attribute\Route;

final class NamedController extends AbstractController
{
    #[Route(path: '/a', methods: ['GET'], name: 'a')]
    public function a(): Response
    {
        return new Response('a');
    }

    #[Route(methods: ['POST'], name: 'b', path: '/b')]
    public function b(): Response
    {
        return new Response('b');
    }

    #[Route(name: 'c', path: '/c')]
    public function c(): Response
    {
        return new Response('c');
    }
}
