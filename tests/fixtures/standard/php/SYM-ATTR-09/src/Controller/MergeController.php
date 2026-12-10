<?php

namespace App\Controller;

use Symfony\Bundle\FrameworkBundle\Controller\AbstractController;
use Symfony\Component\HttpFoundation\Response;
use Symfony\Component\Routing\Attribute\Route;

#[Route('/m', methods: ['GET'])]
final class MergeController extends AbstractController
{
    #[Route('/a', methods: ['POST'])]
    public function a(): Response
    {
        return new Response('a');
    }

    #[Route('/b')]
    public function b(): Response
    {
        return new Response('b');
    }

    #[Route('/c', methods: ['GET', 'POST'])]
    public function c(): Response
    {
        return new Response('c');
    }
}
