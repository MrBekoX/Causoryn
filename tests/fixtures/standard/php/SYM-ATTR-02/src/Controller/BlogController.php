<?php

namespace App\Controller;

use Symfony\Bundle\FrameworkBundle\Controller\AbstractController;
use Symfony\Component\HttpFoundation\Response;
use Symfony\Component\Routing\Attribute\Route;

#[Route('/blog', name: 'blog_')]
final class BlogController extends AbstractController
{
    #[Route('/', name: 'index')]
    public function index(): Response
    {
        return new Response('index');
    }

    #[Route('/{slug}', name: 'show', methods: ['GET'])]
    public function show(): Response
    {
        return new Response('show');
    }

    #[Route('', name: 'root')]
    public function root(): Response
    {
        return new Response('root');
    }
}
