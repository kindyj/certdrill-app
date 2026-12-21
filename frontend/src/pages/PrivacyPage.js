import { Link } from 'react-router';
import './PrivacyPage.css';

function PrivacyPage() {
    return (
        <div className="privacy-page">
            <div className="privacy-inner">

                <div className="privacy-eyebrow">Legal</div>
                <h1 className="privacy-title">Privacy Policy</h1>
                <p className="privacy-meta">
                    <strong>CertDrill</strong> · Effective date: December 20, 2026 · Last updated: December 20, 2026
                </p>

                <section className="privacy-section">
                    <h2 className="privacy-h2">Who we are</h2>
                    <p>CertDrill is an AI-powered certification exam study platform operated by Joshua Kindy as an individual. If you have any questions about this policy, contact us at <a href="mailto:joshkindy@gmail.com">joshkindy@gmail.com</a>.</p>
                </section>

                <section className="privacy-section">
                    <h2 className="privacy-h2">What data we collect</h2>

                    <h3 className="privacy-h3">Account information</h3>
                    <p>When you sign in, authentication is handled by Microsoft Azure Active Directory B2C. Microsoft sends our server a unique identifier for your account and the display name on it. We store both in our database. We do not store your password — Microsoft manages credentials entirely — and our server does not store your email address.</p>

                    <h3 className="privacy-h3">Study activity</h3>
                    <p>We store, linked to your account: the answers you submit (for a free-text question, the text you typed), whether each was correct, the confidence ratings you record, your study goals (the topic and dates), and your answer history. We also store the review schedule we calculate from your answers and ratings (when each question is next due), your up or down votes on videos, and which further-learning resources you have ticked as completed. This data is used solely to personalise your study experience.</p>

                    <h3 className="privacy-h3">Reminder notifications</h3>
                    <p>Reminders are optional and start only if you turn them on in your profile and allow notifications in your browser. When you do, we store your browser's push subscription (the address and keys your browser's push service gives us for sending you a notification), the hour of day you chose, and your time zone offset. We use them to send a daily reminder that names the topic of one of your study goals and the days left until its date. Notifications are delivered through your browser's push service, which is run by your browser's maker. If you turn reminders off, we delete the subscription.</p>

                    <h3 className="privacy-h3">Data stored in your browser</h3>
                    <p>The site keeps the following in your browser's local storage on your device. We use no advertising cookies.</p>
                    <ul className="privacy-list">
                        <li>Sign-in state and tokens, kept by the Microsoft sign-in library so you stay signed in between visits. They stay in your browser until you sign out or clear site data; any script running on this site can read them.</li>
                        <li>Your display settings: theme, page scale, and whether the study sidebar is collapsed.</li>
                        <li>The domain, group and topic you last selected, so Study and Profile reopen where you left off.</li>
                    </ul>
                    <p>The site also keeps a cached copy of its own pages and files in your browser so it loads faster; it does not cache data requests to our servers. Application Insights (see Usage data) may store its own identifier, as described there.</p>

                    <h3 className="privacy-h3">Comments and feedback</h3>
                    <p>If you post a comment on a question or submit feedback through the feedback form, the content of that submission is stored in our database.</p>

                    <h3 className="privacy-h3">Usage data</h3>
                    <p>We run Microsoft Azure Application Insights in your browser to understand how the site is used and to find errors. It records the pages you open (including when you move between pages within the site), errors and unhandled failures in the page, and the requests the site makes (to our servers and to the sign-in service), including the address requested, how long they took and whether they failed. Each record carries technical details about your browser and device, such as browser type, operating system, and screen size, and the address of the page. The service may also record your IP address, or an approximate location derived from it. To tell visits and sessions apart, it may set cookies or store a random identifier in your browser; this identifier is not linked to your name or email address. We do not use this data for advertising.</p>
                    <p>We do not run advertising pixels.</p>
                </section>

                <section className="privacy-section">
                    <h2 className="privacy-h2">How we use your data</h2>
                    <ul className="privacy-list">
                        <li>To deliver and personalise the study experience, including scheduling when each question is next shown to you</li>
                        <li>To send the study reminders you ask for</li>
                        <li>To track your progress and confidence over time</li>
                        <li>To generate AI-powered questions and grade your answers</li>
                        <li>To display relevant YouTube videos for further learning</li>
                        <li>To moderate comments for inappropriate content before they are posted</li>
                    </ul>
                    <p>We do not use your data for advertising, profiling, or any purpose beyond operating the platform.</p>
                </section>

                <section className="privacy-section">
                    <h2 className="privacy-h2">Third parties we share data with</h2>
                    <p>We do not sell your data. We share limited data with the following service providers solely to operate the platform:</p>

                    <div className="privacy-table-wrap">
                        <table className="privacy-table">
                            <thead>
                                <tr>
                                    <th>Provider</th>
                                    <th>Purpose</th>
                                    <th>Data shared</th>
                                </tr>
                            </thead>
                            <tbody>
                                <tr>
                                    <td><strong>Microsoft Azure</strong></td>
                                    <td>Authentication, database, and hosting</td>
                                    <td>Account identity, all app data at rest</td>
                                </tr>
                                <tr>
                                    <td><strong>Microsoft Azure Application Insights</strong></td>
                                    <td>Site usage and error monitoring</td>
                                    <td>Pages viewed, errors, request timings, browser and device details, a random visitor identifier, and possibly your IP address</td>
                                </tr>
                                <tr>
                                    <td><strong>OpenAI</strong></td>
                                    <td>Question generation and answer grading</td>
                                    <td>For question generation and lab guides: topic names, existing question text and answers, and the topic names you type when you ask for a new topic. For free-text answers: the answer you type, together with the correct answer, to compare their meaning. For comment moderation: the text of each comment you post. We do not send your name, email address or account identifier. Answers to multiple-choice questions are not sent</td>
                                </tr>
                                <tr>
                                    <td><strong>Google / YouTube</strong></td>
                                    <td>Relevant video suggestions and embedded video players</td>
                                    <td>Only topic keywords are sent when we look up videos. Videos are embedded using YouTube's privacy-enhanced mode (youtube-nocookie.com). Your browser contacts Google when a video player is shown, so Google receives your IP address and browser details, and any video you play is subject to Google's privacy policy</td>
                                </tr>
                            </tbody>
                        </table>
                    </div>

                    <p>Each provider has their own privacy policy. OpenAI's policy is at <a href="https://openai.com/policies/privacy-policy" target="_blank" rel="noopener noreferrer">openai.com/policies/privacy-policy</a>. Microsoft's is at <a href="https://privacy.microsoft.com" target="_blank" rel="noopener noreferrer">privacy.microsoft.com</a>. Google's is at <a href="https://policies.google.com/privacy" target="_blank" rel="noopener noreferrer">policies.google.com/privacy</a>.</p>
                </section>

                <section className="privacy-section">
                    <h2 className="privacy-h2">Data retention</h2>
                    <p>Your study data is retained for as long as your account is active. If you would like your data deleted, email <a href="mailto:joshkindy@gmail.com">joshkindy@gmail.com</a> and we will remove it within 30 days.</p>
                </section>

                <section className="privacy-section">
                    <h2 className="privacy-h2">Your rights</h2>
                    <p>Regardless of where you are located, you can:</p>
                    <ul className="privacy-list">
                        <li><strong>Access</strong> the data we hold about you</li>
                        <li><strong>Correct</strong> inaccurate data</li>
                        <li><strong>Request deletion</strong> of your data</li>
                        <li><strong>Request a copy</strong> of your data in a portable format</li>
                    </ul>
                    <p>To exercise any of these rights, email <a href="mailto:joshkindy@gmail.com">joshkindy@gmail.com</a>.</p>
                    <p><strong>EU / UK users (GDPR):</strong> Our legal basis for processing your data is contractual necessity — we need it to provide the service you signed up for. You also have the right to lodge a complaint with your local data protection authority.</p>
                    <p><strong>California users (CCPA):</strong> We do not sell personal information. You have the right to know what data we collect and to request its deletion.</p>
                </section>

                <section className="privacy-section">
                    <h2 className="privacy-h2">Security</h2>
                    <p>Your data is stored on Microsoft Azure infrastructure and protected by industry-standard security practices including encryption at rest and in transit. Authentication tokens are issued by Microsoft and are never stored on our servers; your browser keeps a copy so you stay signed in (see Data stored in your browser).</p>
                </section>

                <section className="privacy-section">
                    <h2 className="privacy-h2">Children</h2>
                    <p>CertDrill is an educational platform open to users of all ages. If you are under 13, please ensure a parent or guardian has reviewed this privacy policy and consents to your use of the platform. We do not knowingly collect any data beyond what is described in this policy, and no data is used for advertising or sold. We share data only with the service providers listed above, to operate the platform.</p>
                    <p>If you are a parent or guardian with concerns about your child's account, contact us at <a href="mailto:joshkindy@gmail.com">joshkindy@gmail.com</a> and we will address them promptly.</p>
                </section>

                <section className="privacy-section">
                    <h2 className="privacy-h2">Changes to this policy</h2>
                    <p>If we make material changes, we will update the "Last updated" date at the top of this page. Continued use of the platform after changes constitutes acceptance of the updated policy.</p>
                </section>

                <section className="privacy-section">
                    <h2 className="privacy-h2">Contact</h2>
                    <p><strong>Joshua Kindy</strong><br /><a href="mailto:joshkindy@gmail.com">joshkindy@gmail.com</a></p>
                </section>

                <div className="privacy-back">
                    <Link to="/" className="privacy-back-link">← Back to home</Link>
                </div>

            </div>
        </div>
    );
}

export default PrivacyPage;
