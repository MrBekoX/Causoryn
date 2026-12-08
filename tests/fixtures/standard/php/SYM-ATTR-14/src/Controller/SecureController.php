<?php

namespace App\Controller;

use Symfony\Bridge\Twig\Attribute\Template;
use Symfony\Bundle\FrameworkBundle\Controller\AbstractController;
use Symfony\Component\HttpFoundation\Response;
use Symfony\Component\Routing\Attribute\Route;
use Symfony\Component\Security\Http\Attribute\IsGranted;

final class SecureController extends AbstractController
{
    #[IsGranted('ROLE_ADMIN'), Route('/secure/a', methods: ['GET'])]
    public function a(): Response
    {
        return new Response('a');
    }

    #[Route('/secure/b')]
    #[IsGranted('ROLE_USER')]
    #[Template('b.html.twig')]
    public function b(): Response
    {
        return new Response('b');
    }
}
