<?php

namespace App\Controller;

use Symfony\Bundle\FrameworkBundle\Controller\AbstractController;
use Symfony\Component\HttpFoundation\Response;
use Symfony\Component\Routing\Attribute\Route;

final class BlogController extends AbstractController
{
    #[Route('/blog', name: 'blog_index', methods: ['GET'])]
    public function index(): Response
    {
        return new Response('index');
    }

    #[Route('/blog/new', name: 'blog_new', methods: ['GET', 'POST'])]
    public function create(): Response
    {
        return new Response('create');
    }
}
