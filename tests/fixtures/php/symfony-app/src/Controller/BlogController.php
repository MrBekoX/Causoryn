<?php

namespace App\Controller;

use Symfony\Component\Routing\Attribute\Route;

#[Route('/blog', name: 'blog_')]
final class BlogController
{
    #[Route('/', name: 'index', methods: ['GET'])]
    public function index(): void
    {
    }

    #[Route('/new', methods: ['GET', 'POST'])]
    public function new(): void
    {
    }

    #[Route(path: '/show/{id}')]
    public function show(): void
    {
    }

    #[Route('/computed' . SUFFIX)]
    public function computed(): void
    {
    }

    public function helper(): void
    {
    }
}
