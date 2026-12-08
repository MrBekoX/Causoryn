<?php

namespace App\Controller;

use Symfony\Bundle\FrameworkBundle\Controller\AbstractController;
use Symfony\Component\HttpFoundation\Response;
use Symfony\Component\Routing\Attribute\Route;

final class AnyController extends AbstractController
{
    #[Route('/a')]
    public function a(): Response
    {
        return new Response('a');
    }

    #[Route('/b', methods: [])]
    public function b(): Response
    {
        return new Response('b');
    }
}
