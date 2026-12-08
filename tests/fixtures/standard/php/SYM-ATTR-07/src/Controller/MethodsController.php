<?php

namespace App\Controller;

use Symfony\Bundle\FrameworkBundle\Controller\AbstractController;
use Symfony\Component\HttpFoundation\Response;
use Symfony\Component\Routing\Attribute\Route;

final class MethodsController extends AbstractController
{
    #[Route('/a', methods: 'post')]
    public function a(): Response
    {
        return new Response('a');
    }

    #[Route('/b', methods: ['get', 'Post'])]
    public function b(): Response
    {
        return new Response('b');
    }

    #[Route('/c', methods: 'GET')]
    public function c(): Response
    {
        return new Response('c');
    }
}
