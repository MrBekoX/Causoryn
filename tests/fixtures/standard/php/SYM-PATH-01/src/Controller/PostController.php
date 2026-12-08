<?php

namespace App\Controller;

use Symfony\Bundle\FrameworkBundle\Controller\AbstractController;
use Symfony\Component\HttpFoundation\Response;
use Symfony\Component\Routing\Attribute\Route;

final class PostController extends AbstractController
{
    #[Route('/posts/{id<\d+>}', methods: ['GET'])]
    public function show(int $id): Response
    {
        return new Response('show');
    }
}
