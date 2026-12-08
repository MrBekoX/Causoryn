<?php

namespace App\Controller;

use Symfony\Bundle\FrameworkBundle\Controller\AbstractController;
use Symfony\Component\HttpFoundation\Response;
use Symfony\Component\Routing\Attribute\Route;

final class PositionalController extends AbstractController
{
    #[Route('/a', 'a_name', [], [], [], null, ['POST'])]
    public function a(): Response
    {
        return new Response('a');
    }

    #[Route('/b', 'b_name', ['id' => '\d+'], methods: ['PUT'])]
    public function b(): Response
    {
        return new Response('b');
    }

    #[Route('/c', 'c_name', [], [], [], 'example.com', 'DELETE', 'https')]
    public function c(): Response
    {
        return new Response('c');
    }
}
