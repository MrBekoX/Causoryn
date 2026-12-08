<?php

namespace App\Controller;

use Symfony\Bundle\FrameworkBundle\Controller\AbstractController;
use Symfony\Component\HttpFoundation\Response;
use Symfony\Component\Routing\Attribute\Route;

final class MultiController extends AbstractController
{
    #[Route('/a', name: 'a1')]
    #[Route('/a-alt', name: 'a2', methods: ['POST'])]
    public function a(): Response
    {
        return new Response('a');
    }

    #[Route('/b1', name: 'b1'), Route('/b2', name: 'b2')]
    public function b(): Response
    {
        return new Response('b');
    }
}
